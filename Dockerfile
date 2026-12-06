# Imagen base: Debian Bookworm slim con Node 20 LTS. Se mantiene la base ya
# validada aunque hoy no se instale ningún paquete de sistema: /pedal y
# /partitura dejaron de depender de binarios locales (OpenCV, Tesseract,
# poppler) y se resuelven con un modelo multimodal (ver DECISIONS.md).
FROM node:20-bookworm-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

EXPOSE 3000

# Variables de entorno esperadas en runtime (nunca hardcodeadas en la imagen):
#   GEMINI_API_KEY  → detección de perillas en /pedal y lectura del cifrado en
#                     /partitura. Sin ella, esas pantallas responden con un
#                     mensaje narrado y el resto sigue andando.
#   GEMINI_MODEL    → opcional, modelo multimodal a usar.
CMD ["npm", "start"]
