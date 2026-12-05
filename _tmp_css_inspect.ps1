$c = Get-Content 'd:\Code\WebSSH\static\css\app.min.css' -Raw
[regex]::Matches($c, '--[a-z-]*(header|menu|footer|topbar)[a-z-]*:[^;]+') | ForEach-Object { $_.Value } | Sort-Object -Unique
Write-Output '===== footer rule ====='
[regex]::Matches($c, '\.footer\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== navbar-header ====='
[regex]::Matches($c, '\.navbar-header\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== page-content ====='
[regex]::Matches($c, '\.page-content\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== main-content ====='
[regex]::Matches($c, '\.main-content\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== vertical-menu ====='
[regex]::Matches($c, '\.vertical-menu\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== navbar-brand-box ====='
[regex]::Matches($c, '\.navbar-brand-box\{[^}]*\}') | ForEach-Object { $_.Value }
Write-Output '===== header-item ====='
[regex]::Matches($c, '\.header-item\{[^}]*\}') | ForEach-Object { $_.Value }