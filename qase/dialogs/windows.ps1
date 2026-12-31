# Reads the error box of an app with UI Automation, or closes it with a window
# message.
#
# Usage: windows.ps1 read PID
#        windows.ps1 press PID
#
# "read" prints the texts in the box, and "press" presses its OK button. Both fail
# if the app doesn't show an error box.
#
# Keep this file ASCII, because Windows PowerShell 5.1 doesn't read a file without
# a BOM as UTF-8.

param([string]$Command, [int]$AppPid)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Native {
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
'@

$uia = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$controlType = [System.Windows.Automation.ControlType]

function New-Condition($property, $value) {
    New-Object System.Windows.Automation.PropertyCondition $property, $value
}

# Electron always gives the box the title "Error".
$box = $uia::RootElement.FindAll($scope::Children, (New-Condition $uia::ProcessIdProperty $AppPid)) |
    Where-Object { $_.Current.Name -eq 'Error' } | Select-Object -First 1
if (-not $box) { throw 'the app does not show an error box' }
# Find the OK button by its ID, which is 1, because UI Automation lists the button
# as a pane.
$button = $box.FindFirst($scope::Descendants, (New-Condition $uia::AutomationIdProperty 'CommandButton_1'))
if (-not $button) { throw 'the error box does not have an OK button' }

if ($Command -eq 'read') {
    $lines = $box.FindAll($scope::Descendants, (New-Condition $uia::ControlTypeProperty $controlType::Text)) |
        ForEach-Object { "{0}`n" -f $_.Current.Name }
    # Write bytes, because PowerShell would encode text with the console's code page.
    $bytes = [System.Text.Encoding]::UTF8.GetBytes(-join $lines)
    [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} elseif ($Command -eq 'press') {
    # UI Automation can't press this button. 0x466 is TDM_CLICK_BUTTON, which tells
    # the box to press the button with the ID 1.
    if (-not [Native]::PostMessage([IntPtr]$box.Current.NativeWindowHandle, 0x466, [IntPtr]1, [IntPtr]::Zero)) {
        throw 'PostMessage failed'
    }
} else {
    throw "unknown command $Command"
}
