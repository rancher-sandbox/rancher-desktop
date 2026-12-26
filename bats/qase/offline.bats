load '../tests/helpers/load'

# Replaces the manual QASE case RD-49, except for the list of cached versions in
# the Preferences window. Rancher Desktop runs in its own cgroup, and firewall
# rules cut off only that cgroup, because a CI runner has to stay online. The
# other commands in the tests, such as kubectl, run outside the cgroup, so they
# stay online too.

# RD-49 uses moby, where Kubernetes can run the images pulled by docker.
RD_CONTAINER_ENGINE=moby

# Outside local_setup, because local_teardown_file needs it too.
CGROUP=rancher-desktop-offline
CGROUP_DIR="/sys/fs/cgroup/$CGROUP"

local_setup_file() {
    if ! is_linux; then
        skip "This test needs cgroups and iptables on the host"
    fi
    if semver_eq "$RD_KUBERNETES_VERSION" "$RD_KUBERNETES_ALT_VERSION"; then
        fail "RD_KUBERNETES_VERSION and RD_KUBERNETES_ALT_VERSION must differ"
    fi
    if semver_gt "$RD_KUBERNETES_VERSION" "$RD_KUBERNETES_ALT_VERSION"; then
        export OLD_VERSION=$RD_KUBERNETES_ALT_VERSION
        export NEW_VERSION=$RD_KUBERNETES_VERSION
    else
        export OLD_VERSION=$RD_KUBERNETES_VERSION
        export NEW_VERSION=$RD_KUBERNETES_ALT_VERSION
    fi
}

local_teardown_file() {
    if is_linux && [[ -d $CGROUP_DIR ]]; then
        # The rules don't exist if the tests failed before they went offline.
        change_offline_rules --delete || :
        sudo rmdir "$CGROUP_DIR" || :
    fi
}

local_setup() {
    CACHED_IMAGE=nginx:cached
    CONTAINER_PORT=5500
    FORWARDED_PORT=8080
    OFFLINE_MARKER="$BATS_FILE_TMPDIR/offline"
}

change_offline_rules() { # --insert|--delete
    local iptables
    for iptables in iptables ip6tables; do
        sudo "$iptables" "$1" OUTPUT --match cgroup --path "$CGROUP" \
            ! --out-interface lo --jump REJECT
        # The rule above leaves the loopback interface open, but the host's DNS
        # resolver can listen there.
        sudo "$iptables" "$1" OUTPUT --match cgroup --path "$CGROUP" \
            --out-interface lo --protocol udp --dport 53 --jump REJECT
    done
}

switch_kubernetes_version() { # <version>
    rdctl set --kubernetes.version "$1"
    # wait_for_startup begins with wait_for_container_engine. The old VM can
    # still pass the first checks in there, and the later ones would then have
    # to wait for the whole restart. They time out sooner than wait_for_kubelet,
    # so wait for the kubelet first.
    wait_for_kubelet "$1"
    wait_for_startup "$1"
}

assert_connectivity_check() { # true|false
    run -0 rdctl api /v1/diagnostic_checks
    assert_output
    run -0 jq_output '.checks[] | select(.id == "CONNECTED_TO_INTERNET") | .passed'
    assert_output "$1"
}

assert_image_pull_cannot_connect() {
    run ctrctl pull --quiet "$IMAGE_BUSYBOX"
    assert_failure
    assert_output --partial "dial tcp"
}

assert_nginx_is_served() { # <port>
    run -0 try curl --silent --fail "http://localhost:$1"
    assert_output --partial "Welcome to nginx"
}

@test 'factory reset' {
    factory_reset
}

@test 'start Rancher Desktop in its own cgroup' {
    sudo mkdir "$CGROUP_DIR"
    (
        # Save the PID first, because $BASHPID in the here-string would be the
        # PID of sudo. Everything started from this subshell stays in the cgroup.
        pid=$BASHPID
        sudo tee "$CGROUP_DIR/cgroup.procs" <<<"$pid"
        RD_KUBERNETES_VERSION=$NEW_VERSION start_kubernetes
    )
    wait_for_startup "$NEW_VERSION"
}

@test 'switch to the older Kubernetes version' {
    switch_kubernetes_version "$OLD_VERSION"
}

# https://app.qase.io/case/RD-49
@test 'both Kubernetes versions are cached' {
    run -0 ls "$PATH_CACHE/k3s"
    assert_line --partial "v$OLD_VERSION+k3s"
    assert_line --partial "v$NEW_VERSION+k3s"
}

@test 'pull an image while online' {
    ctrctl pull --quiet "$IMAGE_NGINX"
    # An image without a tag gets the tag "latest", and by default Kubernetes
    # pulls such an image even when it is cached.
    ctrctl tag "$IMAGE_NGINX" "$CACHED_IMAGE"
    try --max 12 --delay 5 assert_connectivity_check true
}

@test 'go offline' {
    change_offline_rules --insert
    touch "$OFFLINE_MARKER"
    try --max 12 --delay 5 assert_connectivity_check false
    # The previous test pulled an image from the same registry, so only the
    # missing network should make this pull fail.
    assert_image_pull_cannot_connect
}

# https://app.qase.io/case/RD-49
@test 'run a container from a cached image' {
    ctrctl run --detach --name web --restart always \
        --publish "$CONTAINER_PORT:80" "$CACHED_IMAGE"
    assert_nginx_is_served "$CONTAINER_PORT"
}

# https://app.qase.io/case/RD-49
@test 'forward a port to a deployment that uses a cached image' {
    kubectl create deployment webapp --image="$CACHED_IMAGE"
    kubectl create service clusterip webapp --tcp=80:80
    try --max 60 --delay 5 assert_kube_deployment_available webapp

    rdctl api --method POST port_forwarding --body \
        "{\"namespace\": \"default\", \"service\": \"webapp\", \"k8sPort\": 80, \"hostPort\": $FORWARDED_PORT}"
    assert_nginx_is_served "$FORWARDED_PORT"
}

# https://app.qase.io/case/RD-49
@test 'upgrade to a cached Kubernetes version' {
    switch_kubernetes_version "$NEW_VERSION"
}

# https://app.qase.io/case/RD-49
@test 'the workloads run again after the upgrade' {
    # The deployment can still show its status from before the upgrade, so run a
    # command in the pod.
    try --max 60 --delay 5 kubectl exec deployment/webapp -- nginx -v
    assert_nginx_is_served "$CONTAINER_PORT"
}

# The bundled kubectl downloads a client into ~/.kuberlr when the cached ones
# don't fit the server. The kubectl commands in these tests could still do that,
# but a user who is offline couldn't.
#
# https://app.qase.io/case/RD-49
@test 'the cached kubectl versions are enough while offline' {
    run -0 find "$HOME/.kuberlr" -name 'kubectl*'
    assert_output
    run -0 find "$HOME/.kuberlr" -name 'kubectl*' -newer "$OFFLINE_MARKER"
    refute_output
}

@test 'Rancher Desktop is still offline' {
    assert_connectivity_check false
    assert_image_pull_cannot_connect
}
