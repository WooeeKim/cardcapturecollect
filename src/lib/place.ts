import { getLang } from './i18n'
import { STATIONS } from './stations'

const MAX_KM = 5

// Nearest subway station to a coordinate, or '' when nothing is within MAX_KM. Named in the app language unless `lang` is given.
export function nearestStation(lat: number, lng: number, lang = getLang()): string {
  let best = ''
  let bestKm = MAX_KM
  for (const [en, ko, a, b] of STATIONS) {
    const km = haversine(lat, lng, a, b)
    if (km < bestKm) {
      bestKm = km
      best = lang === 'ko' ? ko : en
    }
  }
  return best
}

// A station name saved on a card (in whichever language it was made) shown in the app language; anything typed stays as is.
const TO_KO = new Map<string, string>()
const TO_EN = new Map<string, string>()
for (const [en, ko] of STATIONS) {
  if (!TO_KO.has(en)) TO_KO.set(en, ko)
  if (!TO_EN.has(ko)) TO_EN.set(ko, en)
}
export function placeName(place: string, lang = getLang()) {
  return (lang === 'ko' ? TO_KO.get(place) : TO_EN.get(place)) ?? place
}

function haversine(lat1: number, lng1: number, lat2: number, lng2: number) {
  const r = Math.PI / 180
  const dLat = (lat2 - lat1) * r
  const dLng = (lng2 - lng1) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLng / 2) ** 2
  return 12742 * Math.asin(Math.sqrt(h))
}

// (station name only, no "Station")
// Last place used on a card: the starting value when location is denied or no station is near.
const LAST = 'subwayseal.lastPlace'
export function lastPlace() {
  try {
    return (localStorage.getItem(LAST) ?? '').replace(/ Station$/, '')
  } catch {
    return ''
  }
}
export function rememberPlace(place: string) {
  try {
    if (place) localStorage.setItem(LAST, place)
  } catch {
    /* private mode */
  }
}

// Ask the browser for the current spot. Resolves '' if denied / unavailable.
export function locatePlace(): Promise<string> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve('')
    navigator.geolocation.getCurrentPosition(
      (p) => resolve(nearestStation(p.coords.latitude, p.coords.longitude)),
      () => resolve(''),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 },
    )
  })
}

// Self-check: `npx tsx src/lib/place.ts`
const argv = (globalThis as { process?: { argv: string[] } }).process?.argv
if (argv?.[1]?.endsWith('place.ts')) {
  const got = nearestStation(37.5495, 126.9139, 'en')
  if (got !== 'Hapjeong') throw new Error(`expected Hapjeong, got ${got}`)
  if (nearestStation(37.5495, 126.9139, 'ko') !== '합정') throw new Error('expected 합정 in 한국어')
  const kaist = nearestStation(36.3721, 127.3604, 'en')
  if (kaist !== 'Wolpyeong') throw new Error(`expected Wolpyeong near KAIST, got ${kaist}`)
  if (placeName('Hapjeong', 'ko') !== '합정' || placeName('합정', 'en') !== 'Hapjeong') throw new Error('placeName should translate both ways')
  if (placeName('my house', 'ko') !== 'my house') throw new Error('typed places stay as is')
  if (nearestStation(33.0, 125.0) !== '') throw new Error('open sea should be out of range')
  console.log('place ok')
}
