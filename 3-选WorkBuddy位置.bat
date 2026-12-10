@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter='WorkBuddy.exe|WorkBuddy.exe|所有文件 (*.*)|*.*'; $d.Title='请选择你的 WorkBuddy.exe'; $r=$d.ShowDialog(); if($r -eq 'OK'){ [Environment]::SetEnvironmentVariable('WBSWITCH_WORKBUDDY_BIN', $d.FileName, 'User'); [System.Windows.Forms.MessageBox]::Show('已设置完成！' + [char]10 + [char]10 + '位置：' + $d.FileName + [char]10 + [char]10 + '现在请双击桌面 WorkDaddy 图标启动。', 'WorkDaddy') | Out-Null }"
