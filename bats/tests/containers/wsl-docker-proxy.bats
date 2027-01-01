load '../helpers/load'

# wsl-helper's docker proxy listens on /var/run/docker.sock in a WSL
# distribution with integration enabled. The docker() helper runs docker.exe
# when RD_USE_WINDOWS_EXE is set, and docker.exe does not go through that
# proxy.
WSL_DOCKER=("${PATH_RESOURCES}/linux/bin/docker" --host unix:///var/run/docker.sock)
CONTAINER=docker-cp

local_setup() {
    if ! is_windows; then
        skip "The WSL docker proxy runs only on Windows"
    fi
    if ! using_docker; then
        skip "The WSL docker proxy serves only the moby engine"
    fi
}

assert_copied() { # <file>
    local file=$1
    # If the copy hangs, the timeout fails this test. Without it, the whole
    # CI job would wait until its own time limit.
    timeout 60 "${WSL_DOCKER[@]}" cp "${CONTAINER}:/${file}" "${BATS_TEST_TMPDIR}/${file}"
    run -0 docker exec "${CONTAINER}" sha256sum "/${file}"
    local expected=${output%% *}
    run -0 sha256sum "${BATS_TEST_TMPDIR}/${file}"
    assert_output "${expected}  ${BATS_TEST_TMPDIR}/${file}"
}

# The proxy runs as root and records its bind mounts in root's home.
bind_mount_state() {
    wsl.exe --distribution "${WSL_DISTRO_NAME}" --user root --exec \
        cat /root/.local/state/rancher-desktop/docker-binds.json
}

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
}

@test 'wait for the WSL docker proxy' {
    try "${WSL_DOCKER[@]}" version
}

@test 'create a container holding a small and a large file' {
    docker pull "${IMAGE_BUSYBOX}"
    docker run --detach --name "${CONTAINER}" "${IMAGE_BUSYBOX}" sleep inf
    docker exec "${CONTAINER}" dd if=/dev/urandom of=/small bs=1024 count=1
    docker exec "${CONTAINER}" dd if=/dev/urandom of=/large bs=1024 count=4096
}

@test 'docker cp copies a small file out of a container' {
    assert_copied small
}

@test 'docker cp copies a large file out of a container' {
    assert_copied large
}

@test 'docker rm removes the container from the proxy bind mount state' {
    run -0 --separate-stderr "${WSL_DOCKER[@]}" create --name docker-rm --volume "${BATS_TEST_TMPDIR}:/mnt" "${IMAGE_BUSYBOX}" true
    id=${output}
    run -0 --separate-stderr bind_mount_state
    assert_output
    run -0 jq_output '.[].ContainerId'
    assert_output --partial "${id}"
    "${WSL_DOCKER[@]}" rm docker-rm
    run -0 --separate-stderr bind_mount_state
    assert_output
    run -0 jq_output '.[].ContainerId'
    refute_output --partial "${id}"
}
