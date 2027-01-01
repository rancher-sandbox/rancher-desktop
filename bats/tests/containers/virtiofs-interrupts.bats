load '../helpers/load'

local_setup_file() {
    # The guest image only moves virtio-fs devices to INTx under VZ.
    # https://github.com/rancher-sandbox/rancher-desktop/issues/11506
    if ! using_vz_emulation || [[ ${RD_MOUNT_TYPE} != virtiofs ]]; then
        skip "needs VZ emulation with virtiofs mounts"
    fi
}

# Print one "<tag> <pci-address>" line per virtio-fs device in the guest.
virtiofs_devices() {
    run -0 --separate-stderr rdshell ls /sys/fs/virtiofs
    assert_output
    local ids=("${lines[@]}")
    local id
    local tag
    for id in "${ids[@]}"; do
        run -0 --separate-stderr rdshell cat "/sys/fs/virtiofs/${id}/tag"
        tag=${output}
        run -0 --separate-stderr rdshell readlink -f "/sys/fs/virtiofs/${id}/device/.."
        echo "${tag} ${output##*/}"
    done
}

assert_virtiofs_interrupts() { # <INTx|MSI-X>
    local mode=$1
    local devices
    local device
    local pci
    run -0 virtiofs_devices
    mapfile -t devices <<<"${output}"
    run -0 --separate-stderr rdshell cat /proc/interrupts
    assert_output
    for device in "${devices[@]}"; do
        pci=${device#* }
        case ${mode} in
        INTx) refute_line --partial "PCI-MSIX-${pci}" ;;
        MSI-X) assert_line --partial "PCI-MSIX-${pci}" ;;
        *) fail "unknown interrupt mode: ${mode}" ;;
        esac
    done
}

assert_virtiofs_shares_mounted() {
    local devices
    local device
    local mounts
    local tag
    run -0 virtiofs_devices
    mapfile -t devices <<<"${output}"
    run -0 --separate-stderr rdshell cat /proc/mounts
    assert_output
    mounts=${output}
    for device in "${devices[@]}"; do
        tag=${device%% *}
        run grep --count --extended-regexp "^${tag} [^ ]+ virtiofs " <<<"${mounts}"
        assert_output 1
    done
}

assert_setting_in_guest() { # <true|false>
    # Lima copies the env section of lima.yaml to this file on every boot.
    run -0 --separate-stderr rdshell cat /etc/environment
    assert_line "VIRTIOFS_LEGACY_INTERRUPTS=$1"
}

guest_boot_id() {
    RD_TIMEOUT=10s rdshell cat /proc/sys/kernel/random/boot_id
}

assert_guest_rebooted() { # <boot-id before the reboot>
    run -0 --separate-stderr guest_boot_id
    refute_output "$1"
}

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
}

@test 'legacy interrupts are on by default' {
    assert_setting_in_guest true
}

@test 'virtio-fs devices use INTx on Apple silicon and MSI-X on Intel' {
    if is_macos aarch64; then
        assert_virtiofs_interrupts INTx
    else
        assert_virtiofs_interrupts MSI-X
    fi
}

@test 'virtio-fs shares are mounted' {
    assert_virtiofs_shares_mounted
}

@test 'turn legacy interrupts off on the running VM' {
    # While the backend is still starting, rdctl set defers the restart and
    # prints a different message from the one asserted below.
    wait_for_backend
    run -0 --separate-stderr guest_boot_id
    boot_id=${output}
    run -0 rdctl set --experimental.virtual-machine.mount.virtiofs.legacy-interrupts=false
    assert_output --partial 'reconfiguring Rancher Desktop to apply changes'
    try --max 60 --delay 10 assert_guest_rebooted "${boot_id}"
    wait_for_container_engine
    assert_setting_in_guest false
}

@test 'virtio-fs devices keep MSI-X interrupts when legacy interrupts are off' {
    assert_virtiofs_interrupts MSI-X
}

@test 'virtio-fs shares are mounted when legacy interrupts are off' {
    assert_virtiofs_shares_mounted
}
