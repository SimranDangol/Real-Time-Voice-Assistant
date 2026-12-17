import type { Logger } from "pino";
import { getCachedToolResult, setCachedToolResult } from "../redis.js";
import { logger } from "../logger.js";
import { fetchWithRetry } from "../providers/request.js";
import { createReminder, listReminders } from "../db.js";
import { getConfig } from "../config.js";

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

export const TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the current weather and temperature for a given city or location.",
      parameters: {
        type: "object",
        properties: {
          location: {
            type: "string",
            description: "The city or location name, e.g. Pokhara, Kathmandu, Tokyo, New York",
          },
        },
        required: ["location"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "Get the current local time and date for a city or timezone.",
      parameters: {
        type: "object",
        properties: {
          location: {
            type: "string",
            description: "City or region to check the time for (e.g. Pokhara, Tokyo, London, UTC)",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_reminder",
      description: "Save a persistent reminder for the user with a task description and optional time.",
      parameters: {
        type: "object",
        properties: {
          task: {
            type: "string",
            description: "The reminder message or task to remember",
          },
          time: {
            type: "string",
            description: "When the reminder is due (e.g. 5:00 PM, tomorrow morning)",
          },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_reminders",
      description: "List the user's active saved reminders.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
];

// Open-Meteo coordinate lookup for common cities or geocoding fallback
const CITY_COORDS: Record<string, { lat: number; lon: number; name: string }> = {
  pokhara: { lat: 28.2096, lon: 83.9856, name: "Pokhara, Nepal" },
  kathmandu: { lat: 27.7172, lon: 85.324, name: "Kathmandu, Nepal" },
  london: { lat: 51.5074, lon: -0.1278, name: "London, UK" },
  "new york": { lat: 40.7128, lon: -74.006, name: "New York, USA" },
  tokyo: { lat: 35.6762, lon: 139.6503, name: "Tokyo, Japan" },
  paris: { lat: 48.8566, lon: 2.3522, name: "Paris, France" },
  sydney: { lat: -33.8688, lon: 151.2093, name: "Sydney, Australia" },
  delhi: { lat: 28.6139, lon: 77.209, name: "Delhi, India" },
};

const CITY_TIMEZONES: Array<{ keywords: string[]; timeZone: string; label: string }> = [
  { keywords: ["pokhara", "kathmandu", "nepal"], timeZone: "Asia/Kathmandu", label: "Nepal" },
  { keywords: ["london", "uk", "britain", "england"], timeZone: "Europe/London", label: "London" },
  { keywords: ["new york", "nyc", "est", "edt"], timeZone: "America/New_York", label: "New York" },
  { keywords: ["san francisco", "los angeles", "pst", "pdt", "california"], timeZone: "America/Los_Angeles", label: "Pacific Time" },
  { keywords: ["chicago", "cst", "cdt"], timeZone: "America/Chicago", label: "Chicago" },
  { keywords: ["toronto"], timeZone: "America/Toronto", label: "Toronto" },
  { keywords: ["tokyo", "japan"], timeZone: "Asia/Tokyo", label: "Tokyo" },
  { keywords: ["paris", "france"], timeZone: "Europe/Paris", label: "Paris" },
  { keywords: ["berlin", "germany"], timeZone: "Europe/Berlin", label: "Berlin" },
  { keywords: ["sydney", "australia"], timeZone: "Australia/Sydney", label: "Sydney" },
  { keywords: ["delhi", "mumbai", "bangalore", "india", "ist"], timeZone: "Asia/Kolkata", label: "India" },
  { keywords: ["singapore"], timeZone: "Asia/Singapore", label: "Singapore" },
  { keywords: ["dubai", "uae"], timeZone: "Asia/Dubai", label: "Dubai" },
  { keywords: ["utc", "gmt"], timeZone: "UTC", label: "UTC" },
];

async function resolveTimezoneForLocation(
  location: string,
  log: Logger
): Promise<{ timeZone: string; label: string } | null> {
  const normalized = location.trim().toLowerCase();
  if (!normalized) return null;

  for (const entry of CITY_TIMEZONES) {
    if (entry.keywords.some((kw) => normalized.includes(kw))) {
      return { timeZone: entry.timeZone, label: entry.label };
    }
  }

  // Check if user passed an IANA timezone directly (e.g. "Europe/Madrid")
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: location.trim() }).format(new Date());
    return { timeZone: location.trim(), label: location.trim() };
  } catch {
    // Not a direct IANA timezone string
  }

  const cacheKey = `tz:${normalized}`;
  const cachedTz = await getCachedToolResult(cacheKey);
  if (cachedTz) {
    return { timeZone: cachedTz, label: location.trim() };
  }

  try {
    const geoResponse = await fetchWithRetry(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`,
      {},
      {
        provider: "Geocoding",
        timeoutMs: getConfig().toolRequestTimeoutMs,
        log,
      }
    );
    try {
      if (geoResponse.response.ok) {
        const geoData = (await geoResponse.response.json()) as {
          results?: Array<{ name?: string; timezone?: string }>;
        };
        const first = geoData.results?.[0];
        if (first?.timezone) {
          await setCachedToolResult(cacheKey, first.timezone, 86_400);
          return { timeZone: first.timezone, label: first.name ?? location.trim() };
        }
      }
    } finally {
      geoResponse.dispose();
    }
  } catch {
    // Offline or geocoding unreachable; fall back cleanly below
  }

  return null;
}

export interface ToolContext {
  userId?: string;
}

export async function executeTool(
  name: string,
  args: Record<string, any>,
  context: ToolContext = {},
): Promise<string> {
  const log = logger.child({ tool: name });
  log.info("Executing voice tool");

  switch (name) {
    case "get_weather": {
      const location = typeof args.location === "string" ? args.location.trim() : "";
      if (!location) {
        return "I need a city name to check the weather. Which city should I check?";
      }
      const cacheKey = `weather:${location.toLowerCase()}`;

      const cached = await getCachedToolResult(cacheKey);
      if (cached) {
        log.info({ cached: true }, "Returning cached weather result");
        return cached;
      }

      try {
        const key = location.toLowerCase();
        let coords = CITY_COORDS[key];

        if (!coords) {
          const geoResponse = await fetchWithRetry(
            `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`,
            {},
            {
              provider: "Geocoding",
              timeoutMs: getConfig().toolRequestTimeoutMs,
              log,
            }
          );
          try {
            if (geoResponse.response.ok) {
              const geoData = (await geoResponse.response.json()) as any;
              if (geoData?.results?.[0]) {
                coords = {
                  lat: geoData.results[0].latitude,
                  lon: geoData.results[0].longitude,
                  name: `${geoData.results[0].name}, ${geoData.results[0].country ?? ""}`,
                };
              }
            }
          } finally {
            geoResponse.dispose();
          }
        }

        if (!coords) {
          return `I couldn't find weather data for "${location}". Please try a different city name.`;
        }

        const weatherResponse = await fetchWithRetry(
          `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lon}&current_weather=true`,
          {},
          {
            provider: "Weather",
            timeoutMs: getConfig().toolRequestTimeoutMs,
            log,
          }
        );
        try {
          if (!weatherResponse.response.ok) {
            return `The weather service is unavailable for ${coords.name} right now. Please try again in a moment.`;
          }
          const wData = (await weatherResponse.response.json()) as any;
          const current = wData.current_weather;
          if (!current) {
            return `The weather service returned no current conditions for ${coords.name}. Please try again in a moment.`;
          }
          const tempC = Math.round(current.temperature);
          const wind = current.windspeed;
          const result = `In ${coords.name}, it is currently ${tempC}°C with wind speeds of ${wind} km/h.`;
          await setCachedToolResult(cacheKey, result, 120);
          return result;
        } finally {
          weatherResponse.dispose();
        }
      } catch (err) {
        // Honest failure: never invent weather data. The LLM apologizes and
        // answers without it (see llm.ts tool-error handling).
        log.warn({ errorName: err instanceof Error ? err.name : "unknown" }, "Weather tool error");
        return `I couldn't reach the weather service for "${location}" right now. Please try again in a moment.`;
      }
    }

    case "get_current_time": {
      const rawLocation = args.location ? String(args.location).trim() : "";
      const now = new Date();
      const resolved = await resolveTimezoneForLocation(rawLocation, log);

      if (resolved) {
        const timeStr = now.toLocaleTimeString("en-US", {
          timeZone: resolved.timeZone,
          hour: "2-digit",
          minute: "2-digit",
        });
        return `The current time in ${resolved.label} is ${timeStr}.`;
      }

      const timeStr = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
      return `The current time is ${timeStr}.`;
    }

    case "set_reminder": {
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (!task) {
        return "I need a task to remember. What should I remind you about?";
      }
      const time = typeof args.time === "string" ? args.time.trim() : "";
      if (!context.userId) {
        return "I couldn't save the reminder because you're not signed in.";
      }
      await createReminder(task, time || null, context.userId);
      const timeSuffix = time ? ` for ${time}` : "";
      return `I have set a reminder to ${task}${timeSuffix}.`;
    }

    case "list_reminders": {
      if (!context.userId) {
        return "I couldn't access reminders because you're not signed in.";
      }
      const active = await listReminders(false, 10, context.userId);
      if (active.length === 0) {
        return "You have no active reminders right now.";
      }
      const summary = active
        .slice(0, 5)
        .map((r) => (r.dueText ? `${r.task} (${r.dueText})` : r.task))
        .join("; ");
      return `You have ${active.length} active reminder${active.length === 1 ? "" : "s"}: ${summary}.`;
    }

    default:
      return `Tool ${name} executed successfully.`;
  }
}
