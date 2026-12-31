# Reads or clicks Rancher Desktop's tray menu with UI Automation and simulated
# mouse clicks.
#
# Usage: windows.ps1 menu PID
#        windows.ps1 click PID LABEL
#
# "menu" prints "true<TAB>label" for each enabled item and "false<TAB>label" for
# each disabled one. It doesn't print anything if there is no tray icon.
#
# Keep this file ASCII, because Windows PowerShell 5.1 doesn't read a file without
# a BOM as UTF-8.

param([string]$Command, [int]$AppPid, [string]$Label)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class Native {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
}
'@

$uia = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]

function New-Condition($property, $value) {
    New-Object System.Windows.Automation.PropertyCondition $property, $value
}

function Wait-For($seconds, [scriptblock]$condition) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ($true) {
        $value = & $condition
        if ($value) { return $value }
        if ((Get-Date) -ge $deadline) { return $null }
        Start-Sleep -Milliseconds 250
    }
}

function Click-Element($element, $button) {
    $rect = $element.Current.BoundingRectangle
    if (-not [Native]::SetCursorPos($rect.X + $rect.Width / 2, $rect.Y + $rect.Height / 2)) { throw 'SetCursorPos failed' }
    Start-Sleep -Milliseconds 300
    # MOUSEEVENTF_RIGHTDOWN and RIGHTUP, or LEFTDOWN and LEFTUP.
    $down, $up = if ($button -eq 'right') { 0x08, 0x10 } else { 0x02, 0x04 }
    [Native]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 50
    [Native]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
}

# Finds the visible elements with this ID in the taskbar and in the overflow window,
# which shows the hidden icons.
function Get-TrayElements($id) {
    foreach ($class in 'Shell_TrayWnd', 'TopLevelWindowForOverflowXamlIsland') {
        foreach ($window in $uia::RootElement.FindAll($scope::Children, (New-Condition $uia::ClassNameProperty $class))) {
            $window.FindAll($scope::Descendants, (New-Condition $uia::AutomationIdProperty $id)) |
                Where-Object { -not $_.Current.IsOffscreen -and -not $_.Current.BoundingRectangle.IsEmpty }
        }
    }
}

# The taskbar button of the main window has a different ID. Windows puts a space in
# front of the tooltip.
function Get-VisibleIcon {
    Get-TrayElements 'NotifyItemIcon' | Where-Object { $_.Current.Name.Trim() -eq 'Rancher Desktop' } | Select-Object -First 1
}

function Get-OverflowButton {
    Get-TrayElements 'SystemTrayIcon' | Where-Object { $_.Current.Name -match 'hidden icons' } | Select-Object -First 1
}

# The button is called "Show Hidden Icons Hide" while the overflow window is open.
function Test-OverflowOpen($button) {
    $button.Current.Name -match 'Hide$'
}

function Find-Icon {
    if (-not $uia::RootElement.FindFirst($scope::Children, (New-Condition $uia::ClassNameProperty 'Shell_TrayWnd'))) {
        throw 'the desktop does not have a taskbar'
    }
    $icon = Get-VisibleIcon
    if ($icon) { return $icon }
    $button = Get-OverflowButton
    if (-not $button) { return $null }
    # If the overflow window is already open, a click would close it.
    if (-not (Test-OverflowOpen $button)) { Click-Element $button 'left' }
    $icon = Wait-For 5 { Get-VisibleIcon }
    if ($icon) { return $icon }
    $button = Get-OverflowButton
    if ($button -and -not (Test-OverflowOpen $button)) { throw 'the window with the hidden icons did not open' }
}

# The class name excludes the menu bar of the main window.
function Get-MenuItems {
    foreach ($window in $uia::RootElement.FindAll($scope::Children, (New-Condition $uia::ProcessIdProperty $AppPid))) {
        try {
            $window.FindAll($scope::Descendants, (New-Condition $uia::ClassNameProperty 'MenuItemView')) |
                Where-Object { $_.Current.Name }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # A window can close while this function reads it. A closed window doesn't
            # have any menu items, so skip it.
        }
    }
}

function Close-Menu {
    if (-not (Get-MenuItems)) { return }
    # 0x1B is VK_ESCAPE, and flag 2 is KEYEVENTF_KEYUP.
    [Native]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
    [Native]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
    if (-not (Wait-For 5 { -not (Get-MenuItems) })) { throw 'the tray menu did not close' }
}

$icon = Find-Icon
if (-not $icon) {
    if ($Command -eq 'menu') { exit 0 }
    throw 'the app does not have a tray icon'
}
Click-Element $icon 'right'
try {
    $items = @(Wait-For 10 { Get-MenuItems })
    if (-not $items) { throw 'the tray menu did not open' }
    if ($Command -eq 'menu') {
        $lines = $items | ForEach-Object { "{0}`t{1}`n" -f $_.Current.IsEnabled.ToString().ToLower(), $_.Current.Name }
        # Write bytes, because PowerShell would encode text with the console's code page.
        $bytes = [System.Text.Encoding]::UTF8.GetBytes(-join $lines)
        [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
    } elseif ($Command -eq 'click') {
        $item = $items | Where-Object { $_.Current.Name -eq $Label } | Select-Object -First 1
        if (-not $item) { throw "the tray menu does not have the item '$Label'" }
        Click-Element $item 'left'
        if (-not (Wait-For 5 { -not (Get-MenuItems) })) { throw "the tray menu stayed open after the click on '$Label'" }
    } else {
        throw "unknown command $Command"
    }
} finally {
    Close-Menu
}
