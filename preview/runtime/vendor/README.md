# Vendored preview transport dependency

`websockets` — pure-Python client of the TLS-capable RFC 6455 library; see `websockets/LICENSE` (BSD-3-Clause).

Do not move this directory into the hosted Cloud worker or expose it as a page capability. The preview Runner uses a loopback CDP client only. It is not a general network permission for MCL. Rebuild with `preview/scripts/vendor-python.mjs --site-packages …`; packaging never downloads at client startup.
