FROM registry.suse.com/bci/bci-minimal:16.0
ADD extension-icon.svg /extension-icon.svg
RUN ln -s /tmp/rd-bats-vm-file.json /metadata.json
