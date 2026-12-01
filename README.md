# 🎧 XanyPresence

Controlador visual de **Discord Rich Presence** para Windows con letras sincronizadas en tiempo real (Spotify, YouTube y navegador), estado personalizado y bandeja del sistema sin consola en la barra de tareas.

## ✨ Funciones
- **Letras y música en vivo**: detecta Spotify, YouTube y otros reproductores en Windows con variables dinámicas (`{letra}`, `{cancion}`, `{artista}`, `{album}`) y texto alternativo si no hay letra.
- **Fuente de audio seleccionable**: Toda la PC (Automático), Solo Spotify o Solo Navegador (YouTube / PWA).
- **Tipos de actividad**: elige entre **Jugando**, **Escuchando**, **Viendo** o **Compitiendo**.
- **Imágenes y botones personalizados**: sube una imagen desde tu PC con un clic y añade hasta 2 botones de enlace.
- **Previsualización en tiempo real**: vista previa de Perfil, Tarjeta y Lista de miembros.
- **Segundo plano limpio**: se minimiza a la bandeja del sistema (junto al reloj de Windows).

## 🚀 Cómo usarlo (para usuarios)
1. Descarga **`XanyPresence 1.0.0.exe`** desde la sección **[Releases](../../releases)**.
2. Ábrelo *(si aparece Windows SmartScreen por ser una app independiente sin firma comercial, pulsa **Más información → Ejecutar de todas formas**)*.
3. Asegúrate de tener **Discord de escritorio abierto** en tu PC (no funciona desde el navegador).
4. Sigue la guía en pantalla para crear tu app gratuita en el [Discord Developer Portal](https://discord.com/developers/applications) y pegar tu **ID de cliente** (en *OAuth2 → Información del cliente*).

## 🛠️ Compilar desde el código fuente
Requiere **Node.js 20+** en Windows:

```bash
npm install
npm run electron   # Probar en desarrollo
npm run build:exe  # Generar XanyPresence portable .exe en dist/
```
