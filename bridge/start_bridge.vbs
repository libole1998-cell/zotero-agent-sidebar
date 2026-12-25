' Silent windowless launcher for Zotero Agent Sidebar local bridge (Windows)
Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")

bridgeDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(bridgeDir)
serverScript = fso.BuildPath(bridgeDir, "server.py")

pythonw = ""
envPythonw = WshShell.ExpandEnvironmentStrings("%ZOTERO_AGENT_PYTHONW%")
If envPythonw <> "" And envPythonw <> "%ZOTERO_AGENT_PYTHONW%" And fso.FileExists(envPythonw) Then
    pythonw = envPythonw
ElseIf fso.FileExists(fso.BuildPath(repoDir, ".venv\Scripts\pythonw.exe")) Then
    pythonw = fso.BuildPath(repoDir, ".venv\Scripts\pythonw.exe")
ElseIf fso.FileExists(fso.BuildPath(bridgeDir, ".venv\Scripts\pythonw.exe")) Then
    pythonw = fso.BuildPath(bridgeDir, ".venv\Scripts\pythonw.exe")
Else
    pythonw = "pythonw.exe"
End If

WshShell.Run """" & pythonw & """ """ & serverScript & """", 0, False
