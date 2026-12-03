// Plesk tiene este archivo como Application Startup File.
// El servidor real es server.cjs (sesiones, logs, health): se carga desde aquí
// para que ambos caminos sirvan exactamente lo mismo.
require('./server.cjs');
