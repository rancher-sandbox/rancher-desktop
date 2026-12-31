load '../tests/helpers/load'

# Replaces the manual QASE cases RD-8, RD-58, RD-59, RD-69, and RD-91, and the
# part of RD-24 that checks the workloads. The app starts twice. The first start
# has an empty cache. The tests then shut the app down and change files on the
# host before they start it again. At the end, they turn Kubernetes off and on.

local_setup_file() {
    # The ramdisk uses HFS+, which doesn't support sparse files, so the VM's
    # disk image couldn't shrink there.
    RD_USE_RAMDISK=false
}

local_setup() {
    local k3s_arch=amd64
    if [[ $ARCH == aarch64 ]]; then
        k3s_arch=arm64
    fi
    AIRGAP_TAR="k3s-airgap-images-$k3s_arch.tar"
    # The directory name ends with a k3s build number, such as "+k3s1".
    K3S_CACHE=$(printf '%s' "$PATH_CACHE/k3s/v$RD_KUBERNETES_VERSION+k3s"*)
    CACHE_MARKER="$BATS_FILE_TMPDIR/cache-marker"
    KUBECONFIG_FILE="$USERPROFILE/.kube/config"
    GUEST_FILE=/mnt/data/qase-large-file
    USAGE_WITH_FILE="$BATS_FILE_TMPDIR/usage-with-file"
    NODE_PORT=30080
    # Kubernetes uses this k3s image only to create and delete volumes.
    VOLUME_HELPER_IMAGE=rancher/mirrored-library-busybox
}

list_kubernetes_images() {
    # Moby ignores the namespace.
    CONTAINERD_NAMESPACE=k8s.io ctrctl images --format '{{.Repository}}:{{.Tag}}'
}

assert_claim_is_bound() {
    run -0 --separate-stderr kubectl get persistentvolumeclaim webapp --output 'jsonpath={.status.phase}'
    assert_output Bound
}

assert_volume_data_is_served() {
    run -0 try --max 30 --delay 5 curl --silent --fail "http://localhost:$NODE_PORT"
    assert_output "kept"
}

assert_current_context() { # <value in the file>
    run -0 grep '^current-context:' "$KUBECONFIG_FILE"
    assert_output "current-context: $1"
}

assert_vm_state() { # <state>
    run -0 rdctl api /v1/backend_state
    assert_output
    run -0 jq_output .vmState
    assert_output "$1"
}

# Print how much space the VM's sparse disk image takes up on the host.
vm_disk_usage_in_mib() {
    local usage
    usage=$(du -k "$LIMA_HOME/0/disk")
    echo $((${usage%%[[:space:]]*} / 1024))
}

@test 'factory reset and empty the cache' {
    factory_reset --cache
    assert_not_exists "$PATH_CACHE/k3s"
}

@test 'start Rancher Desktop' {
    start_kubernetes
    wait_for_startup
}

# https://app.qase.io/case/RD-58
# https://app.qase.io/case/RD-59
@test 'the k3s images are downloaded as a .tar.zst archive' {
    assert_exists "$K3S_CACHE/$AIRGAP_TAR.zst"
    assert_not_exists "$K3S_CACHE/$AIRGAP_TAR"
}

# https://app.qase.io/case/RD-8
@test 'deploy an app with a volume and a NodePort service' {
    # RD-8 installs the WordPress chart, but images.bash doesn't list its
    # images, so this test uses nginx.
    kubectl apply --filename - <<EOF
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: webapp
spec:
  accessModes:
  - ReadWriteOnce
  resources:
    requests:
      storage: 10Mi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: webapp
spec:
  replicas: 1
  selector:
    matchLabels:
      app: webapp
  template:
    metadata:
      labels:
        app: webapp
    spec:
      volumes:
      - name: data
        persistentVolumeClaim:
          claimName: webapp
      containers:
      - name: webapp
        image: $IMAGE_NGINX
        imagePullPolicy: IfNotPresent
        volumeMounts:
        - name: data
          mountPath: /usr/share/nginx/html
---
apiVersion: v1
kind: Service
metadata:
  name: webapp
spec:
  type: NodePort
  selector:
    app: webapp
  ports:
  - port: 80
    nodePort: $NODE_PORT
EOF
    try --max 60 --delay 5 assert_kube_deployment_available webapp
    assert_claim_is_bound
}

# https://app.qase.io/case/RD-8
@test 'the NodePort serves data from the volume' {
    # The manifest doesn't create this file, so after the restart it can only
    # come from the volume.
    kubectl exec deployment/webapp -- sh -c 'echo kept >/usr/share/nginx/html/index.html'
    assert_volume_data_is_served
}

# The file takes up 1024 MiB, but the checks before and after the shutdown only
# require the disk image to change by 512 MiB. Kubernetes and the container
# engine also write and delete data in the meantime, and that can offset part of
# the change.
#
# https://app.qase.io/case/RD-69
@test 'a large file in the VM grows the disk image' {
    skip_on_windows "Only Lima trims the disk"

    # Without this, the file could reuse blocks that the guest has freed but
    # that still take up space on the host, and the image would grow by less.
    rdsudo /sbin/fstrim /mnt/data
    before=$(vm_disk_usage_in_mib)

    # Random data, so that the host can't store it as a hole.
    rdsudo dd if=/dev/urandom of="$GUEST_FILE" bs=1M count=1024 conv=fsync
    with_file=$(vm_disk_usage_in_mib)
    echo "$with_file" >"$USAGE_WITH_FILE"
    trace "before: $before MiB, with the file: $with_file MiB"
    assert [ "$with_file" -ge "$((before + 512))" ]

    rdsudo rm "$GUEST_FILE"
    # ext4 can trim the freed blocks only once the deletion is committed.
    rdsudo sync
}

# The tests don't create or delete a volume after this, so Kubernetes doesn't
# pull the image again. Only loading the k3s archive can bring it back.
@test 'delete a k3s image from the VM' {
    run -0 list_kubernetes_images
    # For a name without a tag, nerdctl lists only the tag "latest".
    run -0 grep --max-count=1 "$VOLUME_HELPER_IMAGE:[0-9]" <<<"$output"
    image=$output
    CONTAINERD_NAMESPACE=k8s.io run -0 ctrctl images --quiet --no-trunc "$image"
    assert_output
    # The image can have more than one line, all with the same ID.
    CONTAINERD_NAMESPACE=k8s.io ctrctl rmi --force "${lines[0]}"
    run -0 list_kubernetes_images
    refute_output --partial "$VOLUME_HELPER_IMAGE:"
}

@test 'shut down Rancher Desktop' {
    rdctl shutdown
}

# Booting the VM trims the disk too, so this has to run before the restart.
#
# https://app.qase.io/case/RD-69
@test 'the shutdown returns the space of the deleted file to the host' {
    skip_on_windows "Only Lima trims the disk"

    with_file=$(cat "$USAGE_WITH_FILE")
    after=$(vm_disk_usage_in_mib)
    trace "with the file: $with_file MiB, after the shutdown: $after MiB"
    assert [ "$after" -le "$((with_file - 512))" ]
}

# Older Rancher Desktop releases cached the uncompressed archive.
#
# https://app.qase.io/case/RD-58
# https://app.qase.io/case/RD-59
@test 'replace the cached archive with an uncompressed one' {
    zstd --decompress --quiet --rm "$K3S_CACHE/$AIRGAP_TAR.zst"
    assert_exists "$K3S_CACHE/$AIRGAP_TAR"
    assert_not_exists "$K3S_CACHE/$AIRGAP_TAR.zst"
    touch "$CACHE_MARKER"
}

# https://app.qase.io/case/RD-91
@test 'clear the current context in the kubeconfig' {
    run -0 sed 's/^current-context:.*/current-context: ""/' "$KUBECONFIG_FILE"
    assert_output
    create_file "$KUBECONFIG_FILE" <<<"$output"
    assert_current_context '""'
}

@test 'restart Rancher Desktop' {
    launch_the_application
    wait_for_startup
}

# https://app.qase.io/case/RD-58
# https://app.qase.io/case/RD-59
@test 'the uncompressed archive is loaded into the VM without another download' {
    assert_exists "$K3S_CACHE/$AIRGAP_TAR"
    assert_not_exists "$K3S_CACHE/$AIRGAP_TAR.zst"
    run -0 find "$K3S_CACHE" -type f -newer "$CACHE_MARKER"
    refute_output
    # The VM loads the images through this link to the cache.
    rdsudo test -f "/var/lib/rancher/k3s/agent/images/$AIRGAP_TAR"
    run -0 list_kubernetes_images
    assert_output --partial "$VOLUME_HELPER_IMAGE:"
}

# https://app.qase.io/case/RD-91
@test 'an empty current context becomes rancher-desktop' {
    assert_current_context rancher-desktop
}

# https://app.qase.io/case/RD-8
@test 'the NodePort still serves the data after the restart' {
    assert_volume_data_is_served
}

# https://app.qase.io/case/RD-24
@test 'turning Kubernetes off stops its workloads' {
    rdctl set --kubernetes.enabled=false
    # The VM restarts, and its state is DISABLED only once it runs without Kubernetes.
    RD_TIMEOUT=10s try --max 60 --delay 10 assert_vm_state DISABLED
    wait_for_service_status k3s stopped
    run curl --silent --fail --max-time 10 "http://localhost:$NODE_PORT"
    assert_failure
}

# https://app.qase.io/case/RD-24
@test 'turning Kubernetes on again brings back the workloads' {
    rdctl set --kubernetes.enabled=true
    wait_for_kubelet
    assert_volume_data_is_served
}
