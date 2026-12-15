# 🎲 ¿Verdad o Reto? 2.0

Juego de verdad o reto para jugar en grupo desde el móvil, en la misma habitación.
Pensado para chicos y chicas de unos 14 años.

- Una persona crea la partida, escribe los nombres y elige categorías, rondas y comodines.
- Comparte el enlace (WhatsApp, QR o copiar) y cada persona entra eligiendo su nombre.
- En cada turno, el jugador elige **verdad o reto** y la **dificultad** (🟢 1 pt, 🟡 2 pts, 🔴 3 pts).
- Al terminar, el resto vota ✅ cumplido / ❌ no cumplido en 25 segundos. El empate favorece al jugador.
  Si la mitad o más le da ⭐, gana +1 punto extra.
- 🃏 **Comodines** para cambiar de carta, y 🚩 un botón para reportar cartas que no gusten.
- Al final hay podio, premios y botón de **revancha** con la misma gente.

**Categorías:** 🗣️ Salseo adolescente · 😂 Retos graciosos · 👉 ¿Quién es más probable…? ·
🤔 ¿Qué prefieres? · 🎭 Actúa y adivina · 📱 Modo redes · 🧠 Memes y cultura pop

**Privacidad:** no hay cuentas ni emails, solo se guardan nombres. Las partidas se borran
a las 24 horas. Nadie puede leer la base de datos directamente: todo pasa por funciones
que comprueban quién eres.

---

## 🚀 Cómo ponerla en marcha (unos 15 minutos)

### 1. Base de datos en Supabase (gratis)

1. Entra en <https://supabase.com>, crea una cuenta y pulsa **New project**.
   Elige la región de Europa más cercana. Apunta la contraseña de la base de datos, aunque no la vas a necesitar aquí.
2. Cuando esté listo, ve a **SQL Editor**, pega **todo** el contenido de
   [`supabase/schema.sql`](supabase/schema.sql) y pulsa **Run**.
3. Ve a **Project Settings → API** (o **Data API / API Keys**) y copia:
   - la **Project URL** (algo como `https://abcdxyz.supabase.co`)
   - la clave **anon / public** (o la **publishable key**, que empieza por `sb_publishable_`)

> ⚠️ Usa solo la clave *anon* o *publishable*. **Nunca** la *service_role* o *secret*.

### 2. Configurar la app

Abre [`js/config.js`](js/config.js) y pega tus datos:

```js
window.VOR_CONFIG = {
  SUPABASE_URL: 'https://abcdxyz.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOi...',
};
```

### 3. Publicar en GitHub Pages (gratis)

1. Crea un repositorio nuevo en GitHub, por ejemplo `verdad-o-reto`.
2. Sube todos los archivos de esta carpeta, ya sea con `git push` o arrastrándolos en la web de GitHub.
3. En el repositorio ve a **Settings → Pages**. En *Source* elige **Deploy from a branch**,
   después la rama `main` y la carpeta `/ (root)`, y pulsa **Save**.
4. En 1 o 2 minutos tendrás la app en `https://TU-USUARIO.github.io/verdad-o-reto/`.

En el móvil se puede **añadir a la pantalla de inicio** para que parezca una app.

---

## 🛠️ Mantenimiento

**Ver qué cartas se han reportado.** En Supabase, abre el SQL Editor y ejecuta:

```sql
select card_id, card_text, count(*) as veces
from reports group by 1, 2 order by veces desc;
```

**Añadir o quitar cartas.** Se editan en [`js/cards.js`](js/cards.js). Añade cartas nuevas
**al final** de cada lista. Para quitar una carta, mejor cambia su texto en vez de borrar la línea.

**Proyecto en pausa.** Supabase pausa los proyectos gratuitos que llevan una semana sin uso.
Si la app deja de funcionar, entra en supabase.com y pulsa **Restore project**.

**Tiempo real.** La app avisa al resto de móviles al instante con Supabase Realtime.
Si no está disponible, cada móvil se actualiza solo cada 3 segundos, así que funciona igual.

## 📁 Estructura

```
index.html            Página única de la app
css/styles.css        Estilos (pensados para móvil)
js/app.js             Lógica de pantallas y juego
js/cards.js           Banco de ~215 cartas y categorías
js/config.js          Tu URL y clave de Supabase
js/vendor/            Librerías incluidas (Supabase JS 2.120, qrcode-generator 2.0.4)
supabase/schema.sql   Tablas, seguridad y reglas del juego
```
