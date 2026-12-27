use anyhow::Result;
use omp_tools::{Caller, Operation, Request, Start, execute};

#[test]
fn log_numbers_survive_short_results_and_interpreter_resets() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let call = |operation| {
        execute(
            &dir.path().join("chat.db"),
            Request { caller: Caller::Python, batch: "a".into(), checkpoint: None, operation },
        )
    };
    let command = call(Operation::Begin(Start::Cmd))?.text;
    // A shell call allocates an eval number without starting Python.
    assert_eq!(call(Operation::Begin(Start::Eval))?.text, "eval://1");
    let first = call(Operation::Begin(Start::Fresh))?;
    assert_eq!(first.text, "eval://2");
    assert!(first.notice.is_none());
    let program = call(Operation::Begin(Start::Eval))?.text;
    for (reference, label) in [(command, "command"), (program, "result")] {
        call(Operation::Record { reference, text: format!("{label}\n{}", "a".repeat(17000)) })?;
    }
    let reset = call(Operation::Begin(Start::Fresh))?;
    assert_eq!(reset.text, "eval://4");
    assert!(reset.notice.is_some());
    assert!(call(Operation::Read("eval://1".into())).is_err());
    assert_eq!(call(Operation::Read("eval://3:1".into()))?.text, "result\n");
    assert_eq!(call(Operation::Read("cmd://1:1".into()))?.text, "command\n");
    Ok(())
}
