load '../tests/helpers/load'

# Replaces the manual QASE cases RD-73 and RD-182, and the parts of RD-161 that
# need a running VM. Steps without a test here:
# - RD-161: the warning in the Preferences window that virtiofs needs VZ, and
#   the installation of extensions from the catalog.
# - RD-182: the first-run dialog, and the switch from a running VZ setup to QEMU.
#   This file starts with QEMU instead, which saves a start.

# The VZ setup uses virtiofs, whatever mount type the run asks for.
RD_MOUNT_TYPE=virtiofs

local_setup_file() {
    if ! is_macos; then
        skip "VZ is only available on macOS"
    fi
    if ! using_vz_emulation; then
        skip "This file needs VZ, but RD_USE_VZ_EMULATION is false"
    fi
}

local_setup() {
    SNAPSHOT=qemu_emulation
    VOLUME=qemu-data
}

# The setting alone doesn't prove which hypervisor runs the VM. The guest's
# hardware vendor does.
assert_vm_type() { # <vz|qemu>
    local vendor="Apple Inc."
    if [[ $1 == qemu ]]; then
        vendor=QEMU
    fi
    run -0 get_setting .virtualMachine.type
    assert_output "$1"
    run -0 rdshell cat /sys/class/dmi/id/sys_vendor
    assert_output "$vendor"
}

@test 'factory reset and delete all the snapshots' {
    delete_all_snapshots
    factory_reset
}

@test 'start with QEMU' {
    RD_USE_VZ_EMULATION=false
    # QEMU doesn't support virtiofs on macOS.
    RD_MOUNT_TYPE=reverse-sshfs
    start_container_engine
    wait_for_container_engine
    wait_for_backend
    assert_vm_type qemu
}

# https://app.qase.io/case/RD-182
@test 'create a snapshot of the QEMU setup' {
    ctrctl run --rm --volume "$VOLUME:/data" "$IMAGE_BUSYBOX" sh -c 'echo kept >/data/marker'
    # With the app shut down, creating the snapshot doesn't restart the VM.
    rdctl shutdown
    rdctl snapshot create "$SNAPSHOT"
}

@test 'start with VZ after a factory reset' {
    factory_reset
    start_kubernetes
    wait_for_startup
    assert_vm_type vz
}

# https://app.qase.io/case/RD-73
@test 'the Traefik load balancer uses the vznat address' {
    run -0 rdshell ip -4 -o addr show vznat
    assert_output --regexp 'inet [0-9.]+/'
    [[ $output =~ inet\ ([0-9.]+)/ ]]
    vznat_ip=${BASH_REMATCH[1]}

    try --max 30 --delay 10 traefik_ip
    run -0 traefik_ip
    assert_output "$vznat_ip"

    run -0 rdctl info --field ip-address
    assert_output "$vznat_ip"

    # K3s copies the node's external address to the load balancer.
    run -0 kubectl get node --output 'jsonpath={.items[0].status.addresses[?(@.type=="ExternalIP")].address}'
    assert_output "$vznat_ip"
}

# https://app.qase.io/case/RD-161
@test 'the VM mounts the home directory with virtiofs' {
    run -0 get_setting .virtualMachine.mount.type
    assert_output virtiofs
    run -0 rdshell cat /proc/mounts
    assert_line --regexp "^[^ ]+ $HOME virtiofs "
}

# https://app.qase.io/case/RD-161
@test 'a container reads and writes host files' {
    echo from-host >"$BATS_TEST_TMPDIR/host-file"
    # Use --separate-stderr to ignore the messages about pulling the image.
    run -0 --separate-stderr ctrctl run --rm --volume "$BATS_TEST_TMPDIR:/mount" "$IMAGE_BUSYBOX" \
        sh -c 'cat /mount/host-file && echo from-container >/mount/container-file'
    assert_output from-host
    run -0 cat "$BATS_TEST_TMPDIR/container-file"
    assert_output from-container
}

# https://app.qase.io/case/RD-182
@test 'restoring the snapshot switches back to QEMU' {
    # The VZ setup doesn't have the volume, so the one below is from the snapshot.
    run -0 ctrctl volume ls --quiet
    refute_output --partial "$VOLUME"

    # The app is running, so it starts the restored VM.
    rdctl snapshot restore "$SNAPSHOT"
    wait_for_container_engine
    wait_for_backend
    assert_vm_type qemu

    run -0 --separate-stderr ctrctl run --rm --volume "$VOLUME:/data" "$IMAGE_BUSYBOX" cat /data/marker
    assert_output kept
}

@test 'delete the snapshot' {
    delete_all_snapshots
}
