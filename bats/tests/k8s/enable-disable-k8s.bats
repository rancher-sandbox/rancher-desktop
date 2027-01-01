# Test case 8, 13, 22

load '../helpers/load'

@test 'factory reset' {
    factory_reset
}

verify_k8s_is_running() {
    wait_for_container_engine
    wait_for_service_status k3s started
}

@test 'start rancher desktop with kubernetes enabled' {
    start_kubernetes
    wait_for_kubelet
    verify_k8s_is_running
}

@test 'lima.log does not contain the key of the cluster admin' {
    skip_on_windows "Rancher Desktop writes lima.log only on macOS and Linux"
    assert_file_contains "$PATH_LOGS/lima.log" "cat /etc/rancher/k3s/k3s.yaml"
    refute_file_contains "$PATH_LOGS/lima.log" client-key-data
}

@test 'disable kubernetes' {
    rdctl set --kubernetes.enabled=false
    wait_for_container_engine
    wait_for_service_status k3s stopped
}

@test 're-enable kubernetes' {
    rdctl set --kubernetes.enabled=true
    wait_for_kubelet
    verify_k8s_is_running
}
