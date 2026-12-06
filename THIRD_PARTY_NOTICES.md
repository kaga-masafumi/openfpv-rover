# Third-party notices

OpenFPV Rover source is provided under the MIT license for code the project
has the right to relicense. Earlier grants under Apache-2.0 continue to apply
to the versions distributed under those grants.

The source distribution contains no vendored package archives, upstream camera
web-page assets or prebuilt firmware. Install dependencies through PlatformIO,
pip, Cargo and npm. Each dependency retains its own license and copyright notices.

| Component | Attribution and upstream license |
| --- | --- |
| PlatformIO Core 6.1.18 and Espressif32 7.0.1 | PlatformIO contributors. [Core, Apache-2.0](https://github.com/platformio/platformio-core/blob/v6.1.18/LICENSE), [platform, Apache-2.0](https://github.com/platformio/platform-espressif32/blob/v7.0.1/LICENSE). |
| Arduino-ESP32 2.0.17 | Espressif Systems and Arduino contributors. [LGPL-2.1 with component-specific terms](https://github.com/espressif/arduino-esp32/blob/2.0.17/LICENSE.md). |
| ESP-IDF 4.4.7, FreeRTOS, network stacks, toolchains and radio components | Espressif Systems and component authors. [ESP-IDF component notices](https://github.com/espressif/esp-idf/blob/v4.4.7/LICENSE). Toolchains, stacks and precompiled radio libraries retain their package-specific terms. |
| esp32-camera | Espressif Systems and contributors. [Apache-2.0](https://github.com/espressif/esp32-camera/blob/master/LICENSE). The pinned Arduino board package provides the camera SDK. |
| Camera connector pin assignments | Board wiring reference from [Seeed Studio](https://wiki.seeedstudio.com/xiao_esp32s3_camera_usage/). The XIAO pin constants in the source describe the hardware connections. |
| NumPy 2.2.6 | NumPy developers. [BSD-3-Clause and bundled component notices](https://github.com/numpy/numpy/blob/v2.2.6/LICENSE.txt). |
| opencv-python 4.12.0.88 | OpenCV-Python maintainers and OpenCV contributors. [MIT packaging](https://github.com/opencv/opencv-python/blob/88/LICENSE.txt), [Apache-2.0 OpenCV](https://github.com/opencv/opencv/blob/4.12.0/LICENSE). Binary wheels have [additional third-party notices](https://github.com/opencv/opencv-python/blob/88/LICENSE-3RD-PARTY.txt), including FFmpeg and, on Linux non-headless wheels, Qt. |
| pygame 2.6.1 | pygame developers. [LGPL-2.1](https://github.com/pygame/pygame/blob/2.6.1/docs/LGPL.txt). Refer to the wheel notices for bundled SDL and other libraries. |
| pandas 2.2.3 | pandas development team. [BSD-3-Clause](https://github.com/pandas-dev/pandas/blob/v2.2.3/LICENSE). |
| python-dateutil, pytz, tzdata | [python-dateutil, BSD-3-Clause](https://pypi.org/project/python-dateutil/), [pytz, MIT](https://pypi.org/project/pytz/), [tzdata, Apache-2.0 package with IANA data terms](https://pypi.org/project/tzdata/). |
| Python, Tk, Linux networking utilities | System-installed dependencies. [Python license](https://docs.python.org/3/license.html), [Tcl/Tk license](https://www.tcl-lang.org/software/tcltk/license.html), [NetworkManager license](https://networkmanager.dev/docs/api/latest/). |
| Axum, axum-server, bytes, Tokio and tower-http | MIT. See the installed crates' license files and `web-groundstation/Cargo.lock` for the resolved versions. |
| anyhow, rand, Serde and serde_json | MIT or Apache-2.0. See the installed crates' license files. |
| rustls and subtle | rustls is Apache-2.0, ISC, or MIT. subtle is BSD-3-Clause. See the installed crates' license files. |
| React, React DOM and Vite | MIT. See the installed packages' license files and `web-groundstation/ui/package-lock.json` for the resolved versions. |
| TypeScript and Playwright | Apache-2.0. Playwright's test browsers retain their own licenses. |

If distributing firmware binaries or packaging third-party libraries, inventory
the exact linked and bundled components, retain their notices, and meet any
corresponding-source, relinking, or other redistribution obligations before
distributing them. This source release includes links to upstream licenses for
externally installed dependencies.
