load '../helpers/load'

local_setup_file() {
    # Only VZ guests with virtiofs shares move their virtio-fs devices to INTx.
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
    local expected
    local pci
    run -0 virtiofs_devices
    mapfile -t devices <<<"${output}"
    run -0 --separate-stderr rdshell cat /proc/interrupts
    assert_output
    for device in "${devices[@]}"; do
        pci=${device#* }
        expected=${mode}
        # Rosetta's device always keeps MSI-X.
        if [[ ${device%% *} == vz-rosetta ]]; then
            expected=MSI-X
        fi
        case ${expected} in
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
        # Each share is mounted exactly once. A second line means a share was
        # mounted over one that didn't unmount.
        run grep --count --extended-regexp "^${tag} [^ ]+ virtiofs " <<<"${mounts}"
        assert_output 1
    done
}

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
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

@test 'factory reset before turning legacy interrupts off' {
    factory_reset
}

@test 'start container engine with legacy interrupts off' {
    start_container_engine --experimental.virtual-machine.mount.virtiofs.legacy-interrupts=false
    wait_for_container_engine
}

@test 'virtio-fs devices keep MSI-X interrupts when legacy interrupts are off' {
    assert_virtiofs_interrupts MSI-X
}

@test 'virtio-fs shares are mounted when legacy interrupts are off' {
    assert_virtiofs_shares_mounted
}
