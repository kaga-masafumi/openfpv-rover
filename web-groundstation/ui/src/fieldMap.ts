// SPDX-License-Identifier: Apache-2.0
export type Position = { lat: number; lon: number }
export type Region = { center: Position; saved: number; layers: string[] }
export const world = 40075016.686
export const wrap = (x: number) => x - Math.round(x / world) * world
export function project({ lat, lon }: Position) {
  const phi = (Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI) / 180
  return { x: (lon * world) / 360, y: (-world * Math.asinh(Math.tan(phi))) / (2 * Math.PI) }
}
export function unproject(x: number, y: number): Position {
  return {
    lon: (wrap(x) * 360) / world,
    lat: (Math.atan(Math.sinh((-y * 2 * Math.PI) / world)) * 180) / Math.PI,
  }
}
export const cosine = (lat: number) => Math.cos((lat * Math.PI) / 180)
export const colors = ['#244f43', '#235475', '#394759', '#9bb2bf', '#e2b672', '#68b4df', '#d4b899']
type Way = { tags?: Record<string, string>; geometry?: Position[] }
function render(center: Position, ways: Way[]) {
  const layers = colors.map(() => '')
  const origin = project(center)
  let count = 0
  for (const { tags: t, geometry } of ways) {
    if (!t || !geometry || geometry.length < 2) continue
    const i = t.highway
      ? /^(motorway|trunk|primary|secondary|tertiary)$/.test(t.highway)
        ? 4
        : 3
      : t.waterway
        ? 5
        : t.railway
          ? 6
          : t.building
            ? 2
            : t.natural === 'water'
              ? 1
              : 0
    const path = geometry
      .map((p, j) => {
        if (++count > 120000 || !Number.isFinite(p?.lat) || !Number.isFinite(p?.lon)) throw Error()
        const { x, y } = project(p)
        return (j ? 'L' : 'M') + wrap(x - origin.x).toFixed(1) + ' ' + (y - origin.y).toFixed(1)
      })
      .join('')
    layers[i] += path + (i < 3 ? 'Z' : '')
  }
  if (!count) throw Error()
  return { center, layers, saved: Date.now() }
}

// One explicit, bounded vector request. Never bulk-download the online raster tiles.
export async function downloadRegion(p: Position, signal: AbortSignal) {
  const center = { lat: +p.lat.toFixed(4), lon: +p.lon.toFixed(4) }
  const { lat, lon } = center
  const dy = 500 / 111320,
    dx = dy / cosine(lat)
  if (!Number.isFinite(lat + lon) || Math.abs(lat) > 85 || Math.abs(lon) + dx >= 180) throw Error()
  const bounds = [lat - dy, lon - dx, lat + dy, lon + dx].map((n) => n.toFixed(5)).join(',')
  const query =
    '[out:json][timeout:18][maxsize:16777216];(' +
    [
      'highway',
      'building',
      'railway',
      'waterway',
      'natural~"^(water|wood|grassland)$"',
      'leisure=park',
      'landuse~"^(forest|grass|meadow)$"',
    ]
      .map((tag) => 'way[' + tag + '](' + bounds + ');')
      .join('') +
    ');out tags geom;'
  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    body: new URLSearchParams({ data: query }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    redirect: 'error',
  })
  if (!res.ok || !res.body) throw Error()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = '',
    total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > 8000000) {
      await reader.cancel()
      throw Error()
    }
    text += decoder.decode(value, { stream: true })
  }
  const data = JSON.parse(text + decoder.decode())
  if (data.remark || !Array.isArray(data.elements)) throw Error()
  return render(center, data.elements)
}

// One local region per browser profile. Only replace it after a successful transaction.
export async function regionStore(next?: Region | null): Promise<Region | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('openfpv-maps', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('maps')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => resolve(open.result)
  })
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('maps', next === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('maps')
      if (next === null) store.delete('area')
      else if (next) store.put(next, 'area')
      const result = store.get('area')
      tx.oncomplete = () => resolve(result.result ?? null)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
