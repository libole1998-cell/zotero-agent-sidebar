Get-CimInstance Win32_Process | Where-Object { $_.Name -like "python*" -and $_.CommandLine -like "*zotero-agent-sidebar*server.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
