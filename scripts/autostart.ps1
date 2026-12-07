param([ValidateSet('enable', 'disable', 'status')][string]$Mode = 'status')
$ErrorActionPreference = 'Stop'
$name = 'Agentlivecanvas Local Service'
$root = Split-Path -Parent $PSScriptRoot
$wrapper = Join-Path $PSScriptRoot 'service-recover.vbs'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$existing = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue

if ($existing) {
    $actions = @($existing.Actions)
    $action = $actions[0]
    $legacy = $action.Arguments -eq 'scripts/service.mjs start' -and (Split-Path -Leaf $action.Execute) -eq 'node.exe'
    $current = (Split-Path -Leaf $action.Execute) -eq 'wscript.exe' -and $action.Arguments.StartsWith('//B //Nologo "' + $wrapper + '" ', [StringComparison]::OrdinalIgnoreCase)
    if ($actions.Count -ne 1 -or $action.WorkingDirectory.TrimEnd('\') -ne $root.TrimEnd('\') -or -not ($legacy -or $current)) {
        throw 'A task with this name belongs to another installation. No changes were made.'
    }
    $owner = $existing.Principal.UserId
    if ($owner -ne $user -and $owner -ne ($user -split '\\')[-1] -and $owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
        throw 'The existing task belongs to another user. No changes were made.'
    }
}

switch ($Mode) {
    'enable' {
        $node = (Get-Command node.exe -CommandType Application).Source
        $wscript = (Get-Command wscript.exe -CommandType Application).Source
        $action = New-ScheduledTaskAction -Execute $wscript -Argument ('//B //Nologo "' + $wrapper + '" "' + $node + '"') -WorkingDirectory $root
        $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
        $periodic = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
        $periodic.Repetition.StopAtDurationEnd = $false
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
        Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger @($logon, $periodic) -Principal $principal -Settings $settings -Description 'Start Agentlivecanvas at login and check for unexpected exits every minute.' -Force | Out-Null
        Start-ScheduledTask -TaskName $name -TaskPath '\'
        Write-Output 'Login startup and automatic recovery enabled. Use npm start to resume a manually stopped service.'
    }
    'disable' {
        if ($existing) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false }
        Write-Output 'Login startup and automatic recovery disabled. The running service was not stopped.'
    }
    'status' {
        if ($existing) {
            $existing | Select-Object TaskName, State | Format-List
            $existing.Triggers | Select-Object Enabled, @{Name='Trigger';Expression={$_.CimClass.CimClassName}}, @{Name='Interval';Expression={$_.Repetition.Interval}} | Format-Table -AutoSize
            Get-ScheduledTaskInfo -TaskName $name -TaskPath '\' | Select-Object LastRunTime, LastTaskResult, NextRunTime | Format-List
        } else { Write-Output 'Login startup and automatic recovery are not installed.' }
    }
}
