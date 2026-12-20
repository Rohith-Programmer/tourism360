import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  extractJsonObject,
  validateAndNormalizeDayItem,
  validateAndNormalizeItineraryResponse,
} from './src/utils/itineraryValidation.ts';
import {
  VERIFIED_SAFETY_PORTALS,
  buildOpenStreetMapFacilitySearchLinks,
  computeDistanceKm,
  describeWmoWeatherCode,
  detectUrgentSafetyQuery,
  isValidCoordinates,
  resolveDestinationCoordinates,
} from './src/utils/safetyUtils.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT) || 3000;
const geocodeCache = new Map<string, { expiresAt: number; result: GeocodedPlace | null }>();
let nominatimQueue = Promise.resolve();
let lastNominatimRequestAt = 0;

interface GeocodedPlace {
  lat: number;
  lng: number;
  displayName: string;
}

function getOpenStreetMapDirectionsUrl(
  lat: number,
  lng: number,
  originLat?: number,
  originLng?: number
): string {
  const route = isValidCoordinates(originLat, originLng)
    ? `${originLat},${originLng};${lat},${lng}`
    : `${lat},${lng}`;
  return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(route)}`;
}

function fetchNominatimResult(query: string): Promise<GeocodedPlace | null> {
  const request = nominatimQueue.then(async () => {
    const delay = Math.max(0, 1000 - (Date.now() - lastNominatimRequestAt));
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    lastNominatimRequestAt = Date.now();

    const url = new URL(process.env.GEOCODER_URL || 'https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    const response = await withTimeout(
      fetch(url.toString(), {
        headers: {
          'User-Agent': process.env.GEOCODER_USER_AGENT || 'Tourism360/1.0',
          'Accept-Language': 'en',
        },
      }),
      10_000,
      'OpenStreetMap geocoding'
    );
    if (!response.ok) {
      throw new Error(`Geocoding provider returned HTTP ${response.status}.`);
    }
    const results = (await response.json()) as Array<{
      lat?: string;
      lon?: string;
      display_name?: string;
    }>;
    const first = results[0];
    const lat = Number(first?.lat);
    const lng = Number(first?.lon);
    if (!isValidCoordinates(lat, lng)) return null;
    return {
      lat,
      lng,
      displayName: typeof first?.display_name === 'string' ? first.display_name : query,
    };
  });
  nominatimQueue = request.then(
    () => undefined,
    () => undefined
  );
  return request;
}

app.get('/api/maps/geocode', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
  if (query.length < 2) {
    res.status(400).json({ error: 'A location query of at least two characters is required.' });
    return;
  }

  const cacheKey = query.toLowerCase();
  const cached = geocodeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ result: cached.result });
    return;
  }

  try {
    const result = await fetchNominatimResult(query);
    geocodeCache.set(cacheKey, {
      result,
      expiresAt: Date.now() + (result ? 24 * 60 * 60_000 : 60 * 60_000),
    });
    res.json({ result });
  } catch (err) {
    console.error('OpenStreetMap geocoding error:', err);
    res.status(isTimeoutError(err) ? 504 : 502).json({
      error: isTimeoutError(err)
        ? 'Location search timed out. Use a mapped destination or try again later.'
        : 'Location search is temporarily unavailable.',
    });
  }
});

app.post('/api/maps/route', async (req, res) => {
  const coordinates = req.body?.coordinates;
  const profile = req.body?.profile;
  if (
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    coordinates.length > 25 ||
    !coordinates.every(
      (point: unknown) =>
        point &&
        typeof point === 'object' &&
        isValidCoordinates(
          (point as { lat?: unknown }).lat,
          (point as { lng?: unknown }).lng
        )
    ) ||
    !['driving', 'cycling', 'walking'].includes(profile)
  ) {
    res.status(400).json({ error: 'Valid route coordinates and a supported profile are required.' });
    return;
  }

  const routeCoordinates = (coordinates as Array<{ lat: number; lng: number }>)
    .map(({ lat, lng }) => `${lng},${lat}`)
    .join(';');
  const routeBase = (process.env.ROUTING_API_URL || 'https://router.project-osrm.org/route/v1').replace(/\/+$/, '');
  const routeUrl = new URL(`${routeBase}/${profile}/${routeCoordinates}`);
  routeUrl.searchParams.set('overview', 'full');
  routeUrl.searchParams.set('geometries', 'geojson');
  routeUrl.searchParams.set('steps', 'false');

  try {
    const response = await withTimeout(fetch(routeUrl.toString()), 12_000, 'OpenStreetMap routing');
    if (!response.ok) {
      res.status(502).json({ error: `Routing provider returned HTTP ${response.status}.` });
      return;
    }
    const data = (await response.json()) as {
      code?: string;
      routes?: Array<{
        distance?: number;
        duration?: number;
        geometry?: { coordinates?: Array<[number, number]> };
      }>;
    };
    const route = data.routes?.[0];
    if (data.code !== 'Ok' || !route?.geometry?.coordinates?.length) {
      res.status(404).json({ error: 'No road route was found for these locations.' });
      return;
    }
    res.json({
      distanceMeters: route.distance,
      durationSeconds: route.duration,
      coordinates: route.geometry.coordinates,
    });
  } catch (err) {
    console.error('OpenStreetMap routing error:', err);
    res.status(isTimeoutError(err) ? 504 : 502).json({
      error: isTimeoutError(err) ? 'Route calculation timed out.' : 'Route calculation is temporarily unavailable.',
    });
  }
});

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  te: 'Telugu (తెలుగు)',
  hi: 'Hindi (हिन्दी)',
  ta: 'Tamil (தமிழ்)',
  kn: 'Kannada (ಕನ್ನಡ)',
  ml: 'Malayalam (മലയാളം)',
  bn: 'Bengali (বাংলা)',
  mr: 'Marathi (मराठी)',
};

function resolveLanguageName(code?: string): string {
  if (!code || !LANGUAGE_NAMES[code]) return 'English';
  return LANGUAGE_NAMES[code];
}

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function computeIsoDate(startDateStr: string | undefined, offsetDays: number): string {
  if (!startDateStr) return '';
  const dt = new Date(startDateStr + 'T00:00:00');
  if (Number.isNaN(dt.getTime())) return '';
  dt.setDate(dt.getDate() + offsetDays);
  return dt.toISOString().split('T')[0];
}

const ITINERARY_TOTAL_TIMEOUT_MS = 52_000;
const SINGLE_ATTEMPT_TIMEOUT_MS = 32_000;

const ITINERARY_MODEL_CHAIN: Array<{ model: string; thinkingLevel: 'minimal' | 'low' }> = [
  { model: 'gemini-helium', thinkingLevel: 'minimal' },
  { model: 'gemini-3.5-flash-lite', thinkingLevel: 'minimal' },
];

function isNonRetryableGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /API_KEY_INVALID|PERMISSION_DENIED|INVALID_ARGUMENT/i.test(msg);
}

function isTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /timed?\s*out|aborted/i.test(msg);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function createValidatedJsonWithFallback<T>(params: {
  ai: GoogleGenAI;
  systemInstruction: string;
  input: string;
  schema: Record<string, unknown>;
  validate: (parsed: Record<string, unknown>) => T;
  totalTimeoutMs?: number;
  label: string;
}): Promise<T> {
  const deadline = Date.now() + (params.totalTimeoutMs ?? ITINERARY_TOTAL_TIMEOUT_MS);
  let lastError: unknown = null;

  for (let i = 0; i < ITINERARY_MODEL_CHAIN.length; i++) {
    const { model, thinkingLevel } = ITINERARY_MODEL_CHAIN[i];
    const remainingMs = deadline - Date.now();
    if (remainingMs < 3000) {
      break;
    }

    const attemptTimeoutMs =
      i === ITINERARY_MODEL_CHAIN.length - 1
        ? remainingMs
        : Math.min(SINGLE_ATTEMPT_TIMEOUT_MS, remainingMs - 5000);

    try {
      const interaction = await withTimeout(
        params.ai.interactions.create({
          model,
          store: false,
          system_instruction: params.systemInstruction,
          input: params.input,
          generation_config: {
            thinking_level: thinkingLevel,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: params.schema,
          },
        }),
        Math.max(5000, attemptTimeoutMs),
        `${params.label} (${model})`
      );

      const rawText = (interaction.output_text || '').trim();
      const parsed = extractJsonObject(rawText);
      return params.validate(parsed);
    } catch (err) {
      lastError = err;
      console.warn(`[${params.label}] Model ${model} failed:`, err instanceof Error ? err.message : err);
      if (isNonRetryableGeminiError(err)) {
        break;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`${params.label} failed to produce a valid itinerary within the time limit.`);
}

const DAY_ITINERARY_SCHEMA = {
  type: 'object',
  properties: {
    day: { type: 'integer' },
    date: { type: 'string' },
    title: { type: 'string' },
    morning: { type: 'string' },
    afternoon: { type: 'string' },
    evening: { type: 'string' },
    foodAndRestaurants: { type: 'string' },
    openingHoursAndDuration: { type: 'string' },
    estimatedTravelTime: { type: 'string' },
    places: {
      type: 'array',
      items: { type: 'string' },
    },
    timings: { type: 'string' },
    distanceKm: { type: 'number' },
    transportSuggestion: { type: 'string' },
    estimatedExpenseInr: { type: 'number' },
    highlights: { type: 'string' },
  },
  required: [
    'day',
    'date',
    'title',
    'morning',
    'afternoon',
    'evening',
    'foodAndRestaurants',
    'openingHoursAndDuration',
    'estimatedTravelTime',
    'places',
    'timings',
    'distanceKm',
    'transportSuggestion',
    'estimatedExpenseInr',
    'highlights',
  ],
};

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/ai/generate-itinerary', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
    });
    return;
  }

  const {
    startingPoint,
    endingPoint,
    days,
    travellers,
    startDate,
    transportationPreference,
    travelPreferences,
    language,
    destinations,
    budgetPerPerson,
    totalBudget,
    realisticMinimumEstimate,
    replanReason,
  } = req.body || {};

  const rawDays = Number(days);
  const rawTravellers = Number(travellers);
  if (
    typeof startingPoint !== 'string' ||
    !startingPoint.trim() ||
    typeof endingPoint !== 'string' ||
    !endingPoint.trim() ||
    !Number.isFinite(rawDays) ||
    rawDays < 1 ||
    !Number.isFinite(rawTravellers) ||
    rawTravellers < 1
  ) {
    res.status(400).json({ error: 'Starting point, ending point, valid days, and travellers are required.' });
    return;
  }

  const clampedDays = Math.min(Math.max(Math.round(rawDays), 1), 14);
  const clampedTravellers = Math.min(Math.max(Math.round(rawTravellers), 1), 100);
  const langName = resolveLanguageName(language);
  const prefsText =
    Array.isArray(travelPreferences) && travelPreferences.length > 0
      ? travelPreferences.join(', ')
      : 'Balanced (Heritage, Nature, Local Culture, Food)';

  const destinationList =
    Array.isArray(destinations) && destinations.length > 0
      ? destinations
          .map(
            (d: { name?: string; state?: string; city?: string; category?: string; bestMonths?: string }) =>
              `${d.name || ''} (${d.city ? d.city + ', ' : ''}${d.state || ''}; Type: ${d.category || 'Attraction'}; Best: ${d.bestMonths || ''})`
          )
          .join('; ')
      : `${endingPoint} local attractions`;

  const dayDateSchedule = Array.from({ length: clampedDays }, (_, i) => {
    const iso = computeIsoDate(startDate, i);
    return `Day ${i + 1}${iso ? ` (${iso})` : ''}`;
  }).join(', ');

  const prompt = `Plan a practical, geographically optimized, rich day-wise Indian travel itinerary.

Output Language: Write all descriptive text, titles, notes, morning/afternoon/evening schedules, food recommendations, weather alerts, and highlights in ${langName}. Preserve official proper destination names, city names, restaurant names, and hotel names clearly (you may include the English proper name in parentheses for accurate location search).

Trip Parameters:
- Starting Point: ${startingPoint}
- Ending Point / Primary Destination: ${endingPoint}
- Number of Days: ${clampedDays} (${dayDateSchedule})
- Number of Travellers: ${clampedTravellers}
- Travel Start Date: ${startDate || 'Upcoming'}
- Transportation Preference: ${transportationPreference || 'Train'}
- Travel Preferences: ${prefsText}
- Selected Destinations: ${destinationList}
- User Target Budget: INR ${totalBudget ?? 0} total (INR ${budgetPerPerson ?? 0} per person)
- Estimated Realistic Minimum Cost: INR ${realisticMinimumEstimate ?? 0} total
${replanReason ? `- Replan Adjustment Note: ${replanReason}` : ''}

Strict Requirements:
1. Generate exactly ${clampedDays} day entries numbered 1 to ${clampedDays} with matching date strings (YYYY-MM-DD). Keep each field concise, crisp, and actionable.
2. Avoid repeating the same destinations unnecessarily across days. Group nearby spots together geographically on the same day to minimize travel distance and transit time.
3. For EACH day include:
   - morning: specific attractions, timings (e.g., 08:30 AM - 12:00 PM), and approximate entry ticket/activity cost in INR where reliable
   - afternoon: specific attractions, lunch/explore timings (e.g., 01:00 PM - 04:30 PM), and approximate entry ticket/activity cost in INR where reliable
   - evening: sunset, cultural experience, market walk, or leisure activities (e.g., 05:00 PM - 08:00 PM) and estimated cost if ticketed
   - foodAndRestaurants: authentic local dishes and well-known dining areas/restaurants near that day's route
   - openingHoursAndDuration: realistic opening hours & recommended duration per attraction (mention typical weekly closing days where applicable)
   - estimatedTravelTime: total inter-stop travel time for that day (e.g., "2 hrs 15 mins")
   - distanceKm: realistic total road/transit distance in km for that day
   - transportSuggestion: tailored to ${transportationPreference || 'Train'}
   - estimatedExpenseInr: realistic total INR expense for all ${clampedTravellers} travellers for that day (tickets + food + local transit + share of stay)
   - places: concise list of place names visited that day (keep proper names clean for map plotting!)
   - timings: overall day time window (e.g., "08:00 AM - 08:30 PM")
   - highlights: key takeaway or tip for the day
4. Be honest about Indian travel costs. If totalBudget < realisticMinimumEstimate, explicitly note the gap and give practical budget-saving tips inside aiNotes.
5. Provide accurate seasonal weather forecasts (typical conditions for the travel month) and practical travel safety alerts (health, road/hill safety, dress codes, temple norms, monsoon/heat precautions) in weatherAndSafetyAlerts.
6. Recommend 3 well-known real hotels/stays near the route in recommendedHotels with realistic approximate INR price ranges (clearly marked as approx ranges).
7. Recommend 2-3 nearby or alternative Indian destinations (including hidden or community tourism gems) in alternatives.`;

  try {
    const validated = await createValidatedJsonWithFallback({
      ai,
      label: 'generate-itinerary',
      totalTimeoutMs: ITINERARY_TOTAL_TIMEOUT_MS,
      systemInstruction:
        'You are an expert Indian tourism planner for Tourism 360. Provide grounded, concise, realistic, geographically optimized, culturally respectful day-wise travel itineraries across all 28 Indian states and 8 Union Territories. Never invent fake phone numbers or misleading prices. Respond strictly in the requested JSON schema.',
      input: prompt,
      schema: {
        type: 'object',
        properties: {
          itinerary: {
            type: 'array',
            items: DAY_ITINERARY_SCHEMA,
          },
          aiNotes: { type: 'string' },
          weatherAndSafetyAlerts: { type: 'string' },
          recommendedHotels: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                area: { type: 'string' },
                approxPricePerNight: { type: 'string' },
                type: { type: 'string' },
                rating: { type: 'string' },
              },
              required: ['name', 'area', 'approxPricePerNight', 'type'],
            },
          },
          alternatives: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                state: { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['name', 'state', 'reason'],
            },
          },
        },
        required: ['itinerary', 'aiNotes', 'weatherAndSafetyAlerts', 'recommendedHotels', 'alternatives'],
      },
      validate: (parsed) => validateAndNormalizeItineraryResponse(parsed, clampedDays, startDate),
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(validated);
  } catch (err) {
    console.error('Gemini itinerary error:', err);
    const statusCode = isTimeoutError(err) ? 504 : 502;
    const message = isTimeoutError(err)
      ? 'AI itinerary generation exceeded the time limit. Please try again.'
      : err instanceof Error
        ? err.message
        : 'Failed to generate AI itinerary';
    res.status(statusCode).json({ error: message });
  }
});

app.post('/api/ai/regenerate-day', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
    });
    return;
  }

  const {
    dayNumber,
    date,
    startingPoint,
    endingPoint,
    travellers,
    transportationPreference,
    travelPreferences,
    language,
    avoidPlaces,
    currentDayTitle,
  } = req.body || {};

  if (!dayNumber || !endingPoint) {
    res.status(400).json({ error: 'dayNumber and endingPoint are required.' });
    return;
  }

  const langName = resolveLanguageName(language);
  const avoidList = Array.isArray(avoidPlaces) && avoidPlaces.length > 0 ? avoidPlaces.join(', ') : 'none';
  const prefsText =
    Array.isArray(travelPreferences) && travelPreferences.length > 0
      ? travelPreferences.join(', ')
      : 'Heritage, Nature, Local Food, Culture';

  const prompt = `Regenerate Day ${dayNumber}${date ? ` (${date})` : ''} of an Indian travel itinerary from ${startingPoint || endingPoint} to ${endingPoint} for ${travellers || 2} travellers.
Output Language: ${langName} (preserve proper place names clearly for OpenStreetMap location search).
Previous day title (offer a fresh alternative plan): ${currentDayTitle || 'N/A'}
Places ALREADY visited on other days (DO NOT repeat these!): ${avoidList}
Transport Preference: ${transportationPreference || 'Train'}
Travel Preferences: ${prefsText}

Produce a realistic, geographically clustered day plan with morning, afternoon, evening, foodAndRestaurants, openingHoursAndDuration, estimatedTravelTime, distanceKm, transportSuggestion, estimatedExpenseInr, places, timings, title, date, and highlights.`;

  const safeDayNumber = Math.max(1, Math.round(Number(dayNumber)));
  try {
    const dayItem = await createValidatedJsonWithFallback({
      ai,
      label: 'regenerate-day',
      totalTimeoutMs: 40_000,
      systemInstruction:
        'You are Tourism 360 AI Travel Planner. Generate a single concise, non-repetitive, geographically sensible day itinerary item in strict JSON.',
      input: prompt,
      schema: DAY_ITINERARY_SCHEMA,
      validate: (parsed) => validateAndNormalizeDayItem(parsed, safeDayNumber, date),
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json({ dayItem });
  } catch (err) {
    console.error('Gemini regenerate-day error:', err);
    const statusCode = isTimeoutError(err) ? 504 : 502;
    res.status(statusCode).json({
      error: isTimeoutError(err)
        ? 'Regenerating this day took too long. Please try again.'
        : err instanceof Error
          ? err.message
          : 'Failed to regenerate itinerary day',
    });
  }
});

app.post('/api/ai/translate', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server.',
    });
    return;
  }

  const { targetLanguage, payload } = req.body || {};
  if (!targetLanguage || !LANGUAGE_NAMES[targetLanguage] || payload === undefined) {
    res.status(400).json({ error: 'Valid targetLanguage and payload are required.' });
    return;
  }

  if (targetLanguage === 'en') {
    res.json({ translated: payload });
    return;
  }

  const serialized = JSON.stringify(payload);
  if (serialized.length > 45000) {
    res.status(400).json({ error: 'Translation payload exceeds allowed size.' });
    return;
  }

  const langName = resolveLanguageName(targetLanguage);

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      store: false,
      system_instruction:
        `You are a professional Indian multilingual translator for Tourism 360. Translate the human-readable descriptive string values inside the provided JSON into ${langName}. Preserve the exact JSON structure, all object keys, array lengths, numbers, booleans, dates, URLs, currency codes/amounts, and proper Indian destination/place names (you may transliterate or keep English proper names intact where appropriate so users can still search them). Output ONLY the valid JSON object/array matching the exact input structure.`,
      input: serialized,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
      },
    });

    const raw = (interaction.output_text || '').trim();
    const translated = JSON.parse(raw);
    res.json({ translated });
  } catch (err) {
    console.error('Gemini translate error:', err);
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to translate content',
    });
  }
});

app.post('/api/ai/recommendations', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
    });
    return;
  }

  const { travelMonth, budgetPerPerson, interests, preferredRegion, language } = req.body || {};
  const langName = resolveLanguageName(language);

  const prompt = `Recommend 4 Indian tourist destinations in ${langName} (preserve proper destination and state names clearly) based on:
- Travel Month: ${travelMonth || 'October'}
- Budget per person: INR ${budgetPerPerson || 1000}
- Interests: ${interests || 'Heritage, Nature, Local Culture'}
- Preferred Region in India: ${preferredRegion || 'Any'}

Include accurate best-to-visit seasonal reasoning, realistic budget feasibility note (explicitly state if INR ${budgetPerPerson || 1000} covers only a day trip or requires adjusting for stay/intercity travel), and 1 hidden cultural or community tourism tip for each.`;

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      store: false,
      system_instruction:
        'You are Tourism 360 AI Travel Advisor specializing in all 28 Indian states and 8 Union Territories. Never fabricate fake prices or contact details.',
      input: prompt,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            recommendations: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  destination: { type: 'string' },
                  state: { type: 'string' },
                  bestMonths: { type: 'string' },
                  seasonMatch: { type: 'string' },
                  budgetGuidance: { type: 'string' },
                  communityTip: { type: 'string' },
                },
                required: ['destination', 'state', 'bestMonths', 'seasonMatch', 'budgetGuidance', 'communityTip'],
              },
            },
            summary: { type: 'string' },
          },
          required: ['recommendations', 'summary'],
        },
      },
    });

    const parsed = JSON.parse((interaction.output_text || '{}').trim());
    res.json(parsed);
  } catch (err) {
    console.error('Gemini recommendations error:', err);
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to load AI recommendations',
    });
  }
});

app.post('/api/ai/ask', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
    });
    return;
  }

  const { question, context, language } = req.body || {};
  if (!question || typeof question !== 'string') {
    res.status(400).json({ error: 'A travel question is required.' });
    return;
  }

  const langName = resolveLanguageName(language);

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      store: false,
      system_instruction:
        `You are the Tourism 360 India Travel Expert. Answer concisely and accurately in ${langName} (preserving proper place names) about Indian states, Union Territories, seasonal weather, realistic public transport/train options, hidden cultural heritage, and responsible community tourism. Never invent fake phone numbers, addresses, or guaranteed hotel tariffs.`,
      input: `Context: ${context || 'User is exploring India on Tourism 360'}\n\nQuestion: ${question}`,
    });

    res.json({ answer: interaction.output_text || 'No response generated.' });
  } catch (err) {
    console.error('Gemini Q&A error:', err);
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to answer travel question',
    });
  }
});

// =====================================================================
// Safety & Emergency Assistance API Routes
// =====================================================================

function getGeneralSafetyTips(destinationLabel?: string): Array<{
  id: string;
  title: string;
  description: string;
}> {
  const destNote = destinationLabel ? ` in ${destinationLabel}` : ' across India';
  return [
    {
      id: 'tip-erss',
      title: 'Keep Official Emergency Numbers Ready',
      description:
        'Save 112 (pan-India Police, Fire, Ambulance & Disaster Response) and 108 (Ambulance where available), plus the 24x7 Tourist Helpline 1363.',
    },
    {
      id: 'tip-docs',
      title: 'Carry Copies of Essential Documents',
      description: `Keep digital and printed copies of your ID/passport, hotel booking, and local contact details while travelling${destNote}.`,
    },
    {
      id: 'tip-transport',
      title: 'Use Verified Local Transport',
      description:
        'Prefer pre-paid taxi counters at stations/airports or verified app-based cabs, and share your ride details with a trusted contact.',
    },
    {
      id: 'tip-weather',
      title: 'Verify Local Weather & Advisories',
      description:
        'Before visiting hills, coastal areas, forests, or riverbanks, always check official bulletins from IMD (mausam.imd.gov.in) and NDMA Sachet (sachet.ndma.gov.in).',
    },
  ];
}

// 1. AI-Powered Safety Assistant (strictly distinct from verified live alerts)
app.post('/api/safety/assistant', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(500).json({
      error: 'Gemini API key is not configured on the server. Please configure GEMINI_API_KEY in Settings > Secrets.',
    });
    return;
  }

  const { question, destination, language, hasGpsCoordinates } = req.body || {};
  if (typeof question !== 'string' || !question.trim()) {
    res.status(400).json({ error: 'Please enter a safety question.' });
    return;
  }

  const cleanQuestion = question.trim().slice(0, 800);
  const cleanDestination =
    typeof destination === 'string' && destination.trim() ? destination.trim().slice(0, 120) : 'India';
  const langName = resolveLanguageName(language);
  const clientUrgentFlag = detectUrgentSafetyQuery(cleanQuestion);

  const prompt = `Provide practical, responsible tourist safety guidance for a traveller in ${cleanDestination}.
Output Language: ${langName} (preserve proper destination names, law terms, and official agency names clearly).
User has shared GPS coordinates with app: ${hasGpsCoordinates ? 'Yes' : 'No'}
Traveller question: ${cleanQuestion}

Respond concisely covering:
1. Direct safety answer tailored to ${cleanDestination} where relevant (local laws, cultural precautions, common tourist scams, travel safety tips, basic first-aid awareness, or how to locate emergency facilities safely).
2. Honest caveats where conditions vary locally.
3. Never invent emergency phone numbers, specific hospital names/addresses/numbers, or live disaster alerts. For India, the ONLY verified numbers you may cite are 112 (Emergency Response), 108 (Ambulance where available), 1363 (Tourist Helpline), 181 (Women Helpline), and 1098 (Childline).`;

  try {
    const validated = await createValidatedJsonWithFallback({
      ai,
      label: 'safety-assistant',
      totalTimeoutMs: 30_000,
      systemInstruction:
        'You are the Tourism 360 AI Safety Assistant. Give calm, factual, non-alarmist tourist safety guidance. NEVER invent phone numbers, hospital addresses, doctors, or real-time disaster alerts. NEVER act as a doctor or replace emergency dispatch. If a situation sounds urgent or medical, set urgencyLevel to "urgent" and advise contacting 112 / 108 immediately.',
      input: prompt,
      schema: {
        type: 'object',
        properties: {
          answer: { type: 'string' },
          urgencyLevel: { type: 'string', enum: ['general', 'caution', 'urgent'] },
          recommendedAction: { type: 'string' },
        },
        required: ['answer', 'urgencyLevel', 'recommendedAction'],
      },
      validate: (parsed) => {
        const answer = typeof parsed.answer === 'string' ? parsed.answer.trim().slice(0, 3000) : '';
        if (!answer) {
          throw new Error('AI Safety Assistant returned an empty response.');
        }
        const rawUrgency = String(parsed.urgencyLevel || 'general').toLowerCase();
        let urgencyLevel: 'general' | 'caution' | 'urgent' =
          rawUrgency === 'urgent' || rawUrgency === 'caution' ? rawUrgency : 'general';
        if (clientUrgentFlag) {
          urgencyLevel = 'urgent';
        }
        const recommendedAction =
          typeof parsed.recommendedAction === 'string' && parsed.recommendedAction.trim()
            ? parsed.recommendedAction.trim().slice(0, 500)
            : urgencyLevel === 'urgent'
              ? 'If you are in immediate danger or need urgent medical help, call 112 (Emergency Response) or 108 (Ambulance) immediately.'
              : 'Verify local conditions with official authorities and local tourism desks before travelling.';
        return { answer, urgencyLevel, recommendedAction };
      },
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json({
      ...validated,
      sourceType: 'ai_guidance',
      disclaimer:
        'AI-generated general guidance only — not live verified alerts, legal counsel, or medical advice. In emergencies, contact 112 / 108 immediately.',
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('Safety assistant error:', err);
    const statusCode = isTimeoutError(err) ? 504 : 502;
    res.status(statusCode).json({
      error: isTimeoutError(err)
        ? 'The AI Safety Assistant timed out. For urgent help, call 112 or 108 immediately.'
        : err instanceof Error
          ? err.message
          : 'Unable to load AI safety guidance right now.',
    });
  }
});

// 2. Real-Time Safety Alerts (Google Weather API when keyed + Open-Meteo live conditions)
app.post('/api/safety/alerts', async (req, res) => {
  const { latitude, longitude, destination } = req.body || {};
  let lat: number | null = typeof latitude === 'number' ? latitude : null;
  let lng: number | null = typeof longitude === 'number' ? longitude : null;
  let locationLabel =
    typeof destination === 'string' && destination.trim() ? destination.trim().slice(0, 120) : '';

  if (!isValidCoordinates(lat, lng)) {
    const resolved = resolveDestinationCoordinates(locationLabel);
    if (resolved) {
      lat = resolved.lat;
      lng = resolved.lng;
      if (!locationLabel) locationLabel = resolved.matchedLabel;
    } else {
      lat = null;
      lng = null;
    }
  }

  const nowIso = new Date().toISOString();
  const generalSafetyTips = getGeneralSafetyTips(locationLabel || undefined);

  if (!isValidCoordinates(lat, lng)) {
    res.json({
      locationResolved: false,
      locationLabel: locationLabel || 'India',
      coordinates: null,
      officialAlertsAvailable: false,
      liveAlertsSource: 'None (location coordinates required)',
      liveWeatherSource: null,
      lastUpdated: nowIso,
      alerts: [],
      currentWeather: null,
      message:
        'Enter an Indian city/state or share GPS location to check live weather conditions and alerts for that area.',
      verifiedPortals: VERIFIED_SAFETY_PORTALS,
      generalSafetyTips,
    });
    return;
  }

  const validLat = lat as number;
  const validLng = lng as number;
  const alerts: Array<{
    id: string;
    title: string;
    eventType: string;
    severity: 'EXTREME' | 'SEVERE' | 'MODERATE' | 'MINOR' | 'INFO' | 'UNKNOWN';
    urgency?: string;
    areaName?: string;
    description: string;
    instructions: string[];
    startTime?: string;
    expirationTime?: string;
    sourceName: string;
    sourceUrl?: string;
    isLiveOfficial: boolean;
  }> = [];

  const officialAlertsAvailable = false;
  const liveAlertsSource = 'Official alerts are available through the linked IMD and NDMA portals';
  let liveWeatherSource: string | null = null;
  let currentWeather: {
    temperatureC?: number;
    feelsLikeC?: number;
    relativeHumidity?: number;
    precipitationMm?: number;
    windSpeedKmh?: number;
    windGustKmh?: number;
    conditionText: string;
    observedAt: string;
    sourceName: string;
    sourceUrl: string;
  } | null = null;
  let statusMessage = '';

  // Open-Meteo provides current observations without a Maps Platform credential.
  if (!currentWeather) {
    try {
      const omUrl = new URL('https://api.open-meteo.com/v1/forecast');
      omUrl.searchParams.set('latitude', validLat.toFixed(5));
      omUrl.searchParams.set('longitude', validLng.toFixed(5));
      omUrl.searchParams.set(
        'current',
        'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m'
      );
      omUrl.searchParams.set('timezone', 'auto');

      const omRes = await withTimeout(fetch(omUrl.toString()), 8000, 'Open-Meteo weather');
      if (omRes.ok) {
        const omJson = (await omRes.json()) as any;
        const cur = omJson?.current;
        if (cur) {
          const decoded = describeWmoWeatherCode(cur.weather_code);
          currentWeather = {
            temperatureC: typeof cur.temperature_2m === 'number' ? cur.temperature_2m : undefined,
            feelsLikeC:
              typeof cur.apparent_temperature === 'number' ? cur.apparent_temperature : undefined,
            relativeHumidity:
              typeof cur.relative_humidity_2m === 'number' ? cur.relative_humidity_2m : undefined,
            precipitationMm: typeof cur.precipitation === 'number' ? cur.precipitation : undefined,
            windSpeedKmh: typeof cur.wind_speed_10m === 'number' ? cur.wind_speed_10m : undefined,
            windGustKmh: typeof cur.wind_gusts_10m === 'number' ? cur.wind_gusts_10m : undefined,
            conditionText: decoded.label,
            observedAt: typeof cur.time === 'string' ? cur.time : nowIso,
            sourceName: 'Open-Meteo Live Weather API',
            sourceUrl: 'https://open-meteo.com/',
          };
          liveWeatherSource = 'Open-Meteo Live Weather API';

          // Surface transparent, observation-based advisories (explicitly NOT official disaster warnings)
          if (decoded.isSevere && decoded.advisory) {
            alerts.push({
              id: `obs-wmo-${cur.weather_code}`,
              title: `Observed Weather Condition: ${decoded.label}`,
              eventType: 'WEATHER_OBSERVATION',
              severity: 'MODERATE',
              areaName: locationLabel || `${validLat.toFixed(3)}, ${validLng.toFixed(3)}`,
              description: decoded.advisory,
              instructions: [
                'Check official IMD and NDMA Sachet bulletins below for authoritative flood, cyclone, or disaster warnings.',
              ],
              startTime: typeof cur.time === 'string' ? cur.time : nowIso,
              sourceName: 'Open-Meteo Meteorological Observation (Not an Official Disaster Alert)',
              sourceUrl: 'https://open-meteo.com/',
              isLiveOfficial: false,
            });
          } else if (typeof cur.wind_gusts_10m === 'number' && cur.wind_gusts_10m >= 55) {
            alerts.push({
              id: 'obs-wind-gust',
              title: `Strong Wind Gusts Observed (${Math.round(cur.wind_gusts_10m)} km/h)`,
              eventType: 'HIGH_WIND_OBSERVATION',
              severity: 'MINOR',
              areaName: locationLabel || `${validLat.toFixed(3)}, ${validLng.toFixed(3)}`,
              description:
                'Strong gusts detected in current meteorological readings. Exercise caution near coastal, hill, or wooded areas.',
              instructions: ['Check IMD warnings before boating, trekking, or highway travel.'],
              startTime: typeof cur.time === 'string' ? cur.time : nowIso,
              sourceName: 'Open-Meteo Meteorological Observation (Not an Official Disaster Alert)',
              sourceUrl: 'https://open-meteo.com/',
              isLiveOfficial: false,
            });
          } else if (typeof cur.temperature_2m === 'number' && cur.temperature_2m >= 40) {
            alerts.push({
              id: 'obs-heat',
              title: `High Heat Observed (${cur.temperature_2m.toFixed(1)} °C)`,
              eventType: 'HEAT_OBSERVATION',
              severity: 'MODERATE',
              areaName: locationLabel || `${validLat.toFixed(3)}, ${validLng.toFixed(3)}`,
              description:
                'Current air temperature is 40 °C or higher. Stay hydrated and limit direct midday sun exposure.',
              instructions: ['Carry drinking water, rest in shade, and watch for signs of heat exhaustion.'],
              startTime: typeof cur.time === 'string' ? cur.time : nowIso,
              sourceName: 'Open-Meteo Meteorological Observation (Not an Official Disaster Alert)',
              sourceUrl: 'https://open-meteo.com/',
              isLiveOfficial: false,
            });
          }
        }
      }
    } catch (err) {
      console.warn('Open-Meteo fallback failed:', err instanceof Error ? err.message : err);
    }
  }

  if (!officialAlertsAvailable) {
    statusMessage = currentWeather
      ? 'Showing live meteorological observations from Open-Meteo. Official disaster alerts are not fetched here; check the linked NDMA Sachet / IMD portals.'
      : 'Live weather and official alert feeds are currently unavailable. Check NDMA Sachet and IMD directly below.';
  } else if (alerts.length === 0) {
    statusMessage =
      'No active official weather alerts were returned for these coordinates at this time. Continue checking NDMA Sachet / IMD for local updates.';
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json({
    locationResolved: true,
    locationLabel: locationLabel || `${validLat.toFixed(4)}, ${validLng.toFixed(4)}`,
    coordinates: { latitude: validLat, longitude: validLng },
    officialAlertsAvailable,
    liveAlertsSource,
    liveWeatherSource,
    lastUpdated: nowIso,
    alerts,
    currentWeather,
    message: statusMessage,
    verifiedPortals: VERIFIED_SAFETY_PORTALS,
    generalSafetyTips,
  });
});

function buildOverpassQuery(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  category: string
): string {
  const filters: Record<string, string> = {
    all: '["amenity"~"hospital|police|clinic|doctors|pharmacy"]',
    hospital: '["amenity"="hospital"]',
    police: '["amenity"="police"]',
    medical_clinic: '["amenity"~"clinic|doctors"]',
    pharmacy: '["amenity"="pharmacy"]',
    attraction: '["tourism"~"attraction|museum|viewpoint"]',
  };
  const filter = filters[category] || filters.all;
  return `[out:json][timeout:15];(node(around:${radiusMeters},${latitude},${longitude})${filter};way(around:${radiusMeters},${latitude},${longitude})${filter};relation(around:${radiusMeters},${latitude},${longitude})${filter};);out center tags;`;
}

async function fetchOverpassElements(
  latitude: number,
  longitude: number,
  radiusMeters: number,
  category: string
): Promise<Array<Record<string, any>>> {
  const endpoint = process.env.OVERPASS_API_URL || 'https://overpass-api.de/api/interpreter';
  const response = await withTimeout(
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
        'User-Agent': process.env.GEOCODER_USER_AGENT || 'Tourism360/1.0',
      },
      body: `data=${encodeURIComponent(buildOverpassQuery(latitude, longitude, radiusMeters, category))}`,
    }),
    18_000,
    'OpenStreetMap nearby search'
  );
  if (!response.ok) {
    throw new Error(`OpenStreetMap data provider returned HTTP ${response.status}.`);
  }
  const data = (await response.json()) as { elements?: Array<Record<string, any>> };
  return Array.isArray(data.elements) ? data.elements : [];
}

app.post('/api/maps/nearby', async (req, res) => {
  const { latitude, longitude } = req.body || {};
  if (!isValidCoordinates(latitude, longitude)) {
    res.status(400).json({ error: 'Valid latitude and longitude are required.' });
    return;
  }

  const radiusMeters = Math.max(1000, Math.min(15000, Math.round(Number(req.body?.radiusMeters) || 15000)));
  try {
    const elements = await fetchOverpassElements(latitude, longitude, radiusMeters, 'attraction');
    const places = elements
      .map((element) => {
        const lat = typeof element.lat === 'number' ? element.lat : element.center?.lat;
        const lng = typeof element.lon === 'number' ? element.lon : element.center?.lon;
        if (!isValidCoordinates(lat, lng)) return null;
        const tags = element.tags || {};
        const name = typeof tags.name === 'string' ? tags.name : '';
        if (!name) return null;
        return {
          id: `${element.type}/${element.id}`,
          name,
          position: { lat, lng },
          address: [tags['addr:street'], tags['addr:city'] || tags['addr:suburb']]
            .filter((part) => typeof part === 'string' && part.length > 0)
            .join(', ') || undefined,
          mapUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
          distanceKm: computeDistanceKm(latitude, longitude, lat, lng),
        };
      })
      .filter((place): place is NonNullable<typeof place> => Boolean(place))
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, 20);
    res.json({ places, source: 'OpenStreetMap contributors' });
  } catch (err) {
    console.error('OpenStreetMap nearby attractions error:', err);
    res.status(isTimeoutError(err) ? 504 : 502).json({
      error: isTimeoutError(err)
        ? 'Nearby attraction search timed out.'
        : 'Nearby attraction data is temporarily unavailable.',
    });
  }
});

// 3. Nearby Emergency Facilities from OpenStreetMap community data.
app.post('/api/safety/nearby-facilities', async (req, res) => {
  const { latitude, longitude, category, radiusMeters } = req.body || {};
  if (!isValidCoordinates(latitude, longitude)) {
    res.status(400).json({
      error: 'Valid GPS latitude and longitude are required to search nearby emergency facilities.',
    });
    return;
  }

  const validLat = latitude as number;
  const validLng = longitude as number;
  const allowedCategories = new Set(['all', 'hospital', 'police', 'medical_clinic', 'pharmacy']);
  const selectedCategory =
    typeof category === 'string' && allowedCategories.has(category) ? category : 'all';
  const clampedRadius = Math.max(500, Math.min(25000, Math.round(Number(radiusMeters) || 5000)));
  const fallbackLinks = buildOpenStreetMapFacilitySearchLinks(validLat, validLng);
  try {
    const elements = await fetchOverpassElements(validLat, validLng, clampedRadius, selectedCategory);
    const categoryLabels: Record<string, string> = {
      hospital: 'Hospital',
      police: 'Police Station',
      clinic: 'Medical Clinic',
      doctors: 'Medical Clinic',
      pharmacy: 'Pharmacy',
    };
    const facilities = elements
      .map((element) => {
        const fLat = typeof element.lat === 'number' ? element.lat : element.center?.lat;
        const fLng = typeof element.lon === 'number' ? element.lon : element.center?.lon;
        if (!isValidCoordinates(fLat, fLng)) return null;
        const tags = element.tags || {};
        const primaryType = String(tags.amenity || 'facility');
        const name = typeof tags.name === 'string' ? tags.name : categoryLabels[primaryType] || 'Emergency Facility';
        const address = [
          tags['addr:housenumber'],
          tags['addr:street'],
          tags['addr:city'] || tags['addr:suburb'],
          tags['addr:postcode'],
        ].filter((part) => typeof part === 'string' && part.length > 0).join(', ');
        return {
          id: `${element.type}/${element.id}`,
          name,
          category: categoryLabels[primaryType] || primaryType,
          primaryType,
          address: address || 'Address not listed in OpenStreetMap.',
          distanceKm: computeDistanceKm(validLat, validLng, fLat, fLng),
          latitude: fLat,
          longitude: fLng,
          phone: typeof tags.phone === 'string' ? tags.phone : typeof tags['contact:phone'] === 'string' ? tags['contact:phone'] : undefined,
          openNow: null,
          mapUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
          directionsUrl: getOpenStreetMapDirectionsUrl(fLat, fLng, validLat, validLng),
          source: 'openstreetmap' as const,
        };
      })
      .filter((facility): facility is NonNullable<typeof facility> => Boolean(facility))
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, 30);
    res.json({
      configured: true,
      source: 'OpenStreetMap contributors',
      coordinates: { latitude: validLat, longitude: validLng },
      radiusMeters: clampedRadius,
      category: selectedCategory,
      facilities,
      fallbackLinks,
      lastUpdated: new Date().toISOString(),
      message:
        facilities.length === 0
          ? `No matching facilities were found in OpenStreetMap within ${(clampedRadius / 1000).toFixed(1)} km. Try a larger radius or use the OpenStreetMap search links below.`
          : 'OpenStreetMap facility coverage may be incomplete. Confirm details with local emergency services.',
    });
  } catch (err) {
    console.error('OpenStreetMap nearby facilities error:', err);
    res.status(isTimeoutError(err) ? 504 : 502).json({
      configured: true,
      error: isTimeoutError(err)
        ? 'Nearby facilities search timed out. Try again later or use an OpenStreetMap search link.'
        : 'OpenStreetMap facility data is temporarily unavailable.',
      facilities: [],
      fallbackLinks,
    });
  }
});

// Ensure unmatched API routes always return JSON instead of index.html
app.all(['/api', '/api/*'], (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Ensure Express errors (such as invalid JSON bodies) on /api/* always return JSON
app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (req.path.startsWith('/api/')) {
      const status =
        typeof (err as { status?: number })?.status === 'number'
          ? (err as { status: number }).status
          : 500;
      const message =
        status === 400
          ? 'Invalid JSON request payload.'
          : status >= 500 && process.env.NODE_ENV === 'production'
            ? 'Internal server error.'
          : err instanceof Error
            ? err.message
            : 'Internal server error.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  }
);

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error('Unhandled server error:', err);
      if (!res.headersSent) {
        res.status(500).send('Internal server error.');
      }
    }
  );

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Tourism 360 server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
