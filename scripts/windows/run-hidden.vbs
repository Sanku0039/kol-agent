' Runs a PowerShell script of this folder without a window flashing up.
' wscript run-hidden.vbs keep-running.ps1
Dim fso, dir
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
WScript.Quit CreateObject("WScript.Shell").Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\" & WScript.Arguments(0) & """", 0, True)
