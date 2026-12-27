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
    let command = call(Operation::Begin(Start::Cmd))?.text.parse()?;
    // A shell call allocates an eval number without starting Python.
    assert_eq!(call(Operation::Begin(Start::Eval))?.text, "1");
    let first = call(Operation::Begin(Start::Fresh))?;
    assert_eq!(first.text, "2");
    assert!(first.notice.is_none());
    let program = call(Operation::Begin(Start::Eval))?.text.parse()?;
    let save = |kind: &str, number, text: &str| {
        call(Operation::Record { kind: kind.into(), number, text: text.into() })
    };
    let output = format!("command\n{}", "a".repeat(17000));
    let original = save("cmd", command, &output)?.text;
    assert_eq!(save("eval", 1, &output)?.text, original);
    let result = save("eval", program, "result\n")?.text;
    let reset = call(Operation::Begin(Start::Fresh))?;
    assert_eq!(reset.text, "4");
    assert!(reset.notice.is_some());
    assert!(save("cmd", command, "replacement").is_err());
    assert_eq!(call(Operation::Read(format!("{result}:1")))?.text, "result\n");
    assert_eq!(call(Operation::Read(format!("{original}:1")))?.text, "command\n");
    assert_eq!(call(Operation::Read(":/logs".into()))?.text.matches(&original).count(), 1);
    Ok(())
}
