Option Explicit
Dim shell, files, command, exitCode
If WScript.Arguments.Count <> 1 Then WScript.Quit 2
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
command = Chr(34) & WScript.Arguments(0) & Chr(34) & " scripts\service.mjs recover"
' A periodic background check must not open a console window.
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode
