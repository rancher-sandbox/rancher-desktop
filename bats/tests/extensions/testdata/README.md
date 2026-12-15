This directory contains sample docker extensions.

### basic
A basic extension, containing the bare minimum (just an icon).

### missing-icon
As above, but even the icon is missing.

### missing-icon-file
Like the basic extension, but the icon file specified does not exist.

### vm-file
Like the basic extension, but its `metadata.json` is a symlink to a VM file.
The test writes valid metadata to that file. It is built from
`vm-file.Dockerfile`.

### ui
Presents basic UI.  We do not yet test interaction with UI.

### vm-image
Contains a docker image to run.

### vm-compose
Contains a docker compose file to run. (Not supported.)

### host-binaries
Contains binaries to be copied to the host.
