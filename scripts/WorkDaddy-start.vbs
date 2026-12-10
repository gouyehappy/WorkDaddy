Option Explicit
' WorkDaddy 智能启动器：防重复双击
' 规则：
'   1) WorkBuddy 已经在跑 → 直接切到它的窗口，不再启动
'   2) 正在启动中（有 win-launcher 进程）→ 提示"正在启动"，不再启动
'   3) 都没有 → 正常启动

Dim fso, shell, here, nodeBin, cmd, procs

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)

' --- 1) 已在运行？仍由 launcher 统一处理：有 CDP 秒级注入，无 CDP 自动重启注入 ---
' （原"直接激活窗口退出"已移除：WorkBuddy 可能未带调试端口，仅激活无法挂载面板）
On Error Resume Next
Dim wmi, p
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
On Error Goto 0

' --- 2) 正在启动中？提示，不重复启动 ---
Set procs = wmi.ExecQuery("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='node.exe'")
Dim c
For Each p In procs
    c = ""
    On Error Resume Next
    c = p.CommandLine
    On Error Goto 0
    If InStr(1, c, "win-launcher.js", 1) > 0 Then
        MsgBox "WorkDaddy 正在启动中，请稍等十几秒...", 64, "WorkDaddy"
        WScript.Quit 0
    End If
Next

' --- 2.5) 防火墙规则自检（本地定制，2026-10-04）：每次启动前确保 node 有入站放行规则。
' WorkBuddy 更新会换托管 node 版本目录 -> 防火墙按路径匹配的规则失效 -> daemon 端口被拦 -> 启动失败。
' 这里触发计划任务"WorkDaddy FW AutoFix"静默提权维护（幂等，2 秒内），等 3 秒确保完成再启动。
shell.Run "schtasks /Run /TN ""WorkDaddy FW AutoFix""", 0, False
WScript.Sleep 3000

' --- 3) 正常启动（优先 WorkBuddy 托管 node：已有防火墙入站放行规则，可正常监听本地 API；
'        官方内置 runtime\node 在本机无防火墙规则，入站连接会被丢弃导致面板 API 超时）---
nodeBin = FindManagedNode(shell.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions")
If Not fso.FileExists(nodeBin) Then nodeBin = here & "\runtime\node\node.exe"
If Not fso.FileExists(nodeBin) Then nodeBin = "node.exe"

shell.CurrentDirectory = here
cmd = """" & nodeBin & """ --experimental-sqlite """ & here & "\win-launcher.js"""
shell.Run cmd, 0, True

WScript.Quit 0

' 找 WorkBuddy 自带的最新 node
Function FindManagedNode(root)
    FindManagedNode = ""
    If Not fso.FolderExists(root) Then Exit Function
    Dim best, bestName, folder
    best = "" : bestName = ""
    For Each folder In fso.GetFolder(root).SubFolders
        Dim cand
        cand = fso.BuildPath(folder.Path, "node.exe")
        If fso.FileExists(cand) Then
            If best = "" Or folder.Name > bestName Then
                best = cand : bestName = folder.Name
            End If
        End If
    Next
    FindManagedNode = best
End Function
