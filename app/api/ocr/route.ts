import { NextRequest, NextResponse } from 'next/server'
import { GoogleGenAI, Type, createPartFromBase64 } from '@google/genai'
import { CHORD_QUALITIES } from '@/lib/chords'

// La lectura del cifrado la hace un modelo multimodal (Gemini) y no Tesseract:
// Tesseract y pdftoppm son binarios del sistema que Vercel no tiene, y sobre
// fotos de celular Tesseract confundía y omitía acordes. Mismo SDK, clave y
// modelo que /api/pedal/detect. Ver DECISIONS.md y claude-docs/OCR-PARTITURA.md.
const MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite'

// Por debajo del corte del cliente (35 s en PartituraContent) a propósito: así
// el servidor responde con su mensaje de error real antes de que el cliente aborte.
const TIMEOUT_MS = 30_000

// Los sufijos más largos van primero para que la alternancia del regex
// prefiera "maj7" sobre "m" al matchear.
const QUALITY_PATTERN = [...CHORD_QUALITIES].sort((a, b) => b.length - a.length).join('|')

// Red de seguridad sobre la salida del modelo: un token solo pasa si es
// fundamental + alteración opcional + calidad conocida opcional + bajo opcional.
// Así nunca llega a la voz un sufijo que chordToSpanish no sabe narrar.
const CHORD_RE = new RegExp(`^([A-G])([#b]?)(${QUALITY_PATTERN})?(/[A-G][#b]?)?$`)

// El vocabulario de sufijos sale de lib/chords.ts para que el prompt y el
// narrador no se desincronicen nunca.
const PROMPT = `Sos un lector de CIFRADO DE ACORDES para una app que usan músicos ciegos. El usuario no puede ver la partitura ni verificar tu respuesta: un acorde inventado es peor que uno omitido.

TAREA: devolvé, en orden, los símbolos de acorde escritos en la imagen o PDF. Solo el cifrado: nada más.

QUÉ ES CIFRADO (incluir):
- Símbolos de acorde escritos sobre el pentagrama, sobre la letra de una canción o en una grilla de compases. Ejemplos: C, Am, F#m7, Bbmaj7, Dsus4, G/B, E7.
- Cifrado latino (Do, Re, Mi, Fa, Sol, La, Si): convertilo a americano. Do=C, Re=D, Mi=E, Fa=F, Sol=G, La=A, Si=B. Ejemplo: "Lam" → "Am", "Sol7" → "G7", "Fa#m" → "F#m", "Sib" → "Bb".

QUÉ NO ES CIFRADO (ignorar siempre):
- Las notas del pentagrama, las claves, armaduras y compases (4/4, 3/4). NO deduzcas acordes a partir de las notas: si no hay símbolos de acorde escritos, devolvé la lista vacía.
- Título, autor, letra de la canción, indicaciones de tempo, dinámicas (p, f, mf), digitaciones, números de traste o de tablatura, números de compás y de página.
- Letras de ensayo o de sección (una "A" o "B" sola, en un recuadro o al inicio de una sección como "A:", "Intro", "Estribillo"). Una letra suelta dentro de un recuadro NO es un acorde.
- Diagramas de acordes (grillas de cuerdas y trastes) y las listas de "acordes usados" al principio o al final de la hoja: son una leyenda, no la progresión. Solo cuenta el cifrado que aparece a lo largo de la música.
- "N.C.", "%", barras de repetición, "x2", números romanos y números de sistema Nashville.

ORDEN:
- Orden de lectura: renglón por renglón de arriba hacia abajo y, dentro de cada renglón, de izquierda a derecha. Si hay varias páginas, en orden de página.
- NO elimines repeticiones: si dice "Am Am F F", devolvé los cuatro. NO expandas barras de repetición ni "x2": transcribí lo escrito, una vez por cada vez que aparece.

FORMATO DE CADA ACORDE (obligatorio):
- Fundamental en mayúscula: A B C D E F G.
- Alteración opcional: "#" para sostenido y "b" para bemol (convertí ♯ y ♭).
- Sufijo opcional, SOLO uno de estos, escrito exactamente así: ${CHORD_QUALITIES.join(', ')}.
- Bajo opcional: "/" + fundamental + alteración opcional. Ejemplo: "G/B", "D/F#".
- Equivalencias: "−" o "mi" → "m"; "Δ" o "Δ7" → "maj7"; "°" → "dim"; "°7" → "dim7"; "+" → "aug".
- Si el acorde lleva una extensión o alteración que no está en la lista (por ejemplo C7#9, Bm7b5, G6, Cadd11), quitá SOLO la parte que no está en la lista y conservá la fundamental y la calidad base: C7#9 → C7, Bm7b5 → Bm7, G6 → G, Cadd11 → C.
- Sin espacios, sin paréntesis, sin texto adicional.

DUDAS:
- Si un símbolo está tapado, cortado o no se lee con seguridad, omitilo en vez de adivinarlo.
- Si la imagen no tiene cifrado de acordes (por ejemplo, es solo un pentagrama, un texto o no es música), devolvé la lista vacía.`

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    chords: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['chords'],
}

const READ_ERROR_MESSAGE =
  'No se pudo analizar la partitura. Verificá que la imagen sea clara y que el cifrado de acordes esté visible sobre los pentagramas.'

/**
 * Traduce el fallo de la API a un mensaje que el TTS pueda narrar tal cual.
 * Sin esto el usuario escucharía un "error 429" que no le dice qué hacer.
 */
function messageForError(err: unknown): string {
  const status = (err as { status?: number }).status
  const text = err instanceof Error ? err.message : String(err)

  if (status === 429 || /quota|rate limit|RESOURCE_EXHAUSTED/i.test(text)) {
    return 'Se alcanzó el límite de uso del servicio de lectura. Probá de nuevo en unos minutos.'
  }
  if (status === 401 || status === 403 || /API key/i.test(text)) {
    return 'El servicio de lectura de partituras no está configurado correctamente en el servidor.'
  }
  if (/abort|timeout|ETIMEDOUT|fetch failed|ENOTFOUND/i.test(text)) {
    return 'No se pudo conectar con el servicio de lectura. Verificá tu conexión a internet.'
  }
  if (status === 404 || /not available|NOT_FOUND/i.test(text)) {
    return 'El modelo de lectura configurado ya no está disponible. Hay que actualizarlo en el servidor.'
  }
  return READ_ERROR_MESSAGE
}

export async function POST(req: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          'La lectura de partituras necesita conexión a internet y no está configurada en este servidor.',
      },
      { status: 503 }
    )
  }

  // formData() tira si el request no viene como multipart; sin este guard, una
  // petición malformada saldría como 500 en vez del 400 que corresponde.
  let formData: FormData
  try {
    formData = await req.formData()
  } catch {
    return NextResponse.json({ error: 'Imagen no recibida' }, { status: 400 })
  }

  const imageFile = formData.get('image')
  if (!imageFile || !(imageFile instanceof File)) {
    return NextResponse.json({ error: 'Imagen no recibida' }, { status: 400 })
  }

  // Gemini lee PDF directamente: ya no hace falta rasterizar con pdftoppm.
  const isPdf =
    imageFile.type === 'application/pdf' || imageFile.name.toLowerCase().endsWith('.pdf')
  const mimeType = isPdf ? 'application/pdf' : imageFile.type || 'image/jpeg'

  try {
    const ai = new GoogleGenAI({ apiKey })
    const response = await ai.models.generateContent({
      model: MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            createPartFromBase64(Buffer.from(await imageFile.arrayBuffer()).toString('base64'), mimeType),
            { text: PROMPT },
          ],
        },
      ],
      config: {
        // temperature 0: la misma foto debería dar la misma lectura.
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        httpOptions: { timeout: TIMEOUT_MS },
      },
    })

    const parsed = JSON.parse(response.text ?? '{}') as { chords?: unknown }
    const raw = Array.isArray(parsed.chords)
      ? parsed.chords.filter((c): c is string => typeof c === 'string').map((c) => c.trim())
      : []

    // No se deduplica: las repeticiones son parte real de la progresión.
    return NextResponse.json({
      chords: raw.filter((c) => CHORD_RE.test(c)),
      rawText: raw.join(' '),
    })
  } catch (err) {
    return NextResponse.json({ error: messageForError(err) }, { status: 500 })
  }
}
