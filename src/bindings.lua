local call = ...
local function invoke(name, arg, extra)
    if type(arg) ~= "string" or (extra ~= nil and type(extra) ~= "string") then
        error(name .. " expects string arguments", 3)
    end
    local ok, value, summary = call(name, arg, extra)
    if not ok then error(value, 0) end
    if name == "web" and extra ~= nil then return value, summary end
    return value
end

function read(path) return invoke("read", path) end
function edit(patch) invoke("edit", patch) end
function run(command, directory) return invoke("run", command, directory) end
function web(query, focus) return invoke("web", query, focus) end
