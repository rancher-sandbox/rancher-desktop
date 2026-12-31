load '../helpers/load'

# Replaces the parts of the manual QASE cases RD-3 (install for the current
# user) and RD-4 (install for all users) that check what the MSI installed.
# RD_LOCATION tells which kind of installation to expect. Both cases also start
# the application with Kubernetes, and networking/windows-ports.bats does that.
# e2e/first-run-window.e2e.spec.ts checks the first-run dialog. The installer's
# pages and the tray icon don't have a test.

local_setup() {
    skip_on_unix
    if [[ ! $RD_LOCATION =~ ^(system|user)$ ]]; then
        skip "This test requires Rancher Desktop to be installed by the MSI"
    fi
}

installed_for_all_users() {
    [[ $RD_LOCATION == system ]]
}

powershell_output() { # <script>
    # In CI, PSModulePath has the modules of PowerShell 7 first, and
    # powershell.exe can't load some of them. Its own modules are in the machine's
    # PSModulePath.
    # shellcheck disable=SC2016 # $env is a PowerShell variable.
    local reset_module_path='$env:PSModulePath = [Environment]::GetEnvironmentVariable("PSModulePath", "Machine")'
    powershell.exe -NoProfile -NonInteractive -Command "$reset_module_path; $1" | no_cr
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'the application is only in the directory for this kind of installation' {
    system_dir="$PROGRAMFILES/Rancher Desktop"
    user_dir="$LOCALAPPDATA/Programs/Rancher Desktop"
    if installed_for_all_users; then
        assert_file_exists "$system_dir/Rancher Desktop.exe"
        assert_not_exists "$user_dir"
    else
        assert_file_exists "$user_dir/Rancher Desktop.exe"
        assert_not_exists "$system_dir"
    fi
}

path_entries() { # <Machine or User>
    powershell_output "[Environment]::GetEnvironmentVariable('PATH', '$1') -split ';'"
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'the tools are only in the PATH for this kind of installation' {
    scope=User
    other_scope=Machine
    if installed_for_all_users; then
        scope=Machine
        other_scope=User
    fi
    resources=$(wslpath -w "$PATH_RESOURCES")

    run -0 path_entries "$scope"
    assert_line "$resources\\win32\\bin\\"
    assert_line "$resources\\win32\\docker-cli-plugins\\"
    assert_line "$resources\\linux\\bin\\"
    assert_line "$resources\\linux\\docker-cli-plugins\\"

    run -0 path_entries "$other_scope"
    refute_output --partial "Rancher Desktop"
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'a new process finds rdctl' {
    # The processes of this test run may have started before the installation, so
    # build the PATH from the registry, as Windows does when the user logs in.
    # shellcheck disable=SC2016 # PowerShell expands these variables.
    script='
        $machine = [Environment]::GetEnvironmentVariable("PATH", "Machine")
        $user = [Environment]::GetEnvironmentVariable("PATH", "User")
        $env:PATH = "$machine;$user"
        (Get-Command rdctl.exe).Source'
    run -0 powershell_output "$script"
    assert_output "$(wslpath -w "$PATH_RESOURCES/win32/bin/rdctl.exe")"
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'the shortcuts on the desktop and in the start menu point to the application' {
    application=$(wslpath -w "${PATH_RESOURCES%/resources/resources}/Rancher Desktop.exe")
    # The MSI creates advertised shortcuts. They refer to a component of the MSI,
    # and their TargetPath is only the path of an icon, so ask Windows Installer
    # for the program. The output has the arguments in brackets, so "[]" means that
    # the shortcut doesn't have any.
    # shellcheck disable=SC2016 # PowerShell expands these variables.
    script='
        $shell = New-Object -ComObject WScript.Shell
        $installer = New-Object -ComObject WindowsInstaller.Installer
        function Get-ComProperty($object, $name, $parameters) {
            $object.GetType().InvokeMember($name, "GetProperty", $null, $object, $parameters)
        }
        foreach ($name in "CommonDesktopDirectory", "CommonPrograms", "DesktopDirectory", "Programs") {
            $folder = [Environment]::GetFolderPath($name, "DoNotVerify")
            $link = "$folder\Rancher Desktop.lnk"
            if (Test-Path $link) {
                $record = Get-ComProperty $installer "ShortcutTarget" @($link)
                $product = [string](Get-ComProperty $record "StringData" @(1))
                $component = [string](Get-ComProperty $record "StringData" @(3))
                $program = Get-ComProperty $installer "ComponentPath" @($product, $component)
                $arguments = $shell.CreateShortcut($link).Arguments
                "${name}: $program [$arguments]"
            }
        }'
    run -0 powershell_output "$script"
    if installed_for_all_users; then
        assert_output - <<EOF
CommonDesktopDirectory: $application []
CommonPrograms: $application []
EOF
    else
        assert_output - <<EOF
DesktopDirectory: $application []
Programs: $application []
EOF
    fi
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'only an installation for all users sets AdminInstall in the registry' {
    # shellcheck disable=SC2016 # $null is a PowerShell variable.
    run -0 powershell_output \
        '[Microsoft.Win32.Registry]::GetValue("HKEY_LOCAL_MACHINE\SOFTWARE\SUSE\RancherDesktop", "AdminInstall", $null)'
    if installed_for_all_users; then
        assert_output true
    else
        refute_output
    fi
}

# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'only an installation for all users adds firewall rules' {
    host_switch=$(wslpath -w "$PATH_RESOURCES/win32/internal/host-switch.exe")
    # shellcheck disable=SC2016 # PowerShell expands these variables.
    script='
        Get-NetFirewallRule -DisplayName "Rancher Desktop*" | Sort-Object DisplayName | ForEach-Object {
            $program = ($_ | Get-NetFirewallApplicationFilter).Program
            "$($_.DisplayName): $($_.Enabled) $($_.Direction) $($_.Action) $($_.Profile) $program"
        }'
    run -0 powershell_output "$script"
    if installed_for_all_users; then
        assert_output - <<EOF
Rancher Desktop Networking Domain Exception: True Inbound Allow Domain $host_switch
Rancher Desktop Networking Private Exception: True Inbound Allow Private $host_switch
EOF
    else
        refute_output
    fi
}

# Both cases mention the privileged service of older releases. Neither kind of
# installation has it now.
#
# https://app.qase.io/case/RD-3
# https://app.qase.io/case/RD-4
@test 'the privileged service is not installed' {
    run -0 powershell_output '(Get-Service).Name'
    # Every Windows system has this service, so an empty list fails here.
    assert_line EventLog
    refute_line --partial RancherDesktop
}
