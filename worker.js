const FEEDS = [
  { category: "Apple", url: "https://www.dealnews.com/b13/Apple/?rss=1" },
  { category: "Tech", url: "https://www.dealnews.com/c142/Electronics/?rss=1" },
  { category: "Tech", url: "https://www.dealnews.com/c124/Computers/?rss=1" },
];

// Only recognizable brands. This intentionally excludes generic accessories
// and no-name chargers/cables even when a deal feed promotes them.
const KNOWN_BRANDS = [
  "apple", "samsung", "google", "microsoft", "sony", "lg", "dell", "hp",
  "lenovo", "asus", "acer", "msi", "nintendo", "playstation", "xbox",
  "bose", "jbl", "beats", "sennheiser", "logitech", "razer", "corsair",
  "anker", "belkin", "netgear", "tp-link", "ubiquiti", "eero", "ring",
  "nest", "arlo", "wyze", "aqara", "philips hue", "nanoleaf", "lutron",
  "ecobee", "irobot", "roborock", "dyson", "garmin", "fitbit", "meta",
  "amazon echo", "fire tv", "roku", "sonos", "Marshall".toLowerCase(),
  "sandisk", "western digital", "seagate", "crucial", "samsung galaxy",
  "pixel", "surface", "kindle", "steam deck", "dji", "gopro", "canon",
  "nikon", "fujifilm", "brother", "epson", "nvidia", "amd", "intel",
];
const EXCLUDED_WORDS = [
  "power strip", "charging cable", "usb cable", "wall charger", "car charger",
  "phone case", "screen protector", "extension cord", "gift card",
  "charging station", "wireless charger", "magnetic charger", "lifetime license",
  "photo book", "fill light", "replacement band", "watch band",
];
const SMART_HOME_WORDS = [
  "matter", "thread", "smart plug", "smart bulb", "smart light", "smart lock",
  "smart thermostat", "homepod", "apple tv", "aqara", "hue", "nanoleaf",
  "homekit", "robot vacuum", "video doorbell", "smart speaker", "echo",
  "nest", "ring", "arlo", "wyze", "lutron", "ecobee", "sonos",
];

function decode(value = "") {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(item, name) {
  const match = item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return match ? decode(match[1]) : "";
}

function parseFeed(xml, fallbackCategory) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((match) => {
    const item = match[1];
    const title = tag(item, "title");
    const priceText = tag(item, "dealnews:price");
    const price = priceText ? Number(priceText) : null;
    const imageMatch = item.match(/<media:content[^>]+url=["']([^"']+)["']/i);
    return {
      title,
      url: tag(item, "link"),
      price: Number.isFinite(price) ? price : null,
      retailer: tag(item, "dealnews:retailer") || null,
      category: fallbackCategory,
      feedCategory: tag(item, "dealnews:category") || null,
      publishedAt: tag(item, "pubDate") || null,
      expiresAt: tag(item, "dealnews:expires") || null,
      image: imageMatch ? decode(imageMatch[1]) : null,
      source: "DealNews",
    };
  }).filter((deal) => deal.title && deal.url);
}

function relevant(deal) {
  const haystack = `${deal.title} ${deal.feedCategory || ""}`.toLowerCase();
  if (EXCLUDED_WORDS.some((word) => haystack.includes(word))) return false;
  const hasKnownBrand = KNOWN_BRANDS.some((brand) => {
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
  });
  if (!hasKnownBrand) return false;
  if (SMART_HOME_WORDS.some((word) => haystack.includes(word))) deal.category = "Smart home";
  else if (haystack.includes("apple") || /airpods|iphone|ipad|macbook|apple watch|homepod|airtag/.test(haystack)) deal.category = "Apple";
  else deal.category = "Tech";
  return true;
}

async function loadDeals() {
  const results = await Promise.allSettled(FEEDS.map(async (feed) => {
    const response = await fetch(feed.url, {
      headers: {
        "user-agent": "Matterloop/1.0 (+https://matterloop.blcorp.workers.dev/)",
        accept: "application/rss+xml, application/xml, text/xml",
      },
      cf: { cacheTtl: 21600, cacheEverything: true },
    });
    if (!response.ok) throw new Error(`${feed.category} feed returned ${response.status}`);
    return parseFeed(await response.text(), feed.category);
  }));

  const now = Date.now();
  const seen = new Set();
  const deals = results
    .flatMap((result) => result.status === "fulfilled" ? result.value : [])
    .filter(relevant)
    .filter((deal) => !deal.expiresAt || Date.parse(deal.expiresAt) > now)
    .filter((deal) => {
      const key = deal.url.split("?")[0];
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0))
    .slice(0, 18);

  if (!deals.length) throw new Error("No current deals were returned by the feeds");
  return {
    updatedAt: new Date().toISOString(),
    source: "DealNews RSS",
    note: "Prices and availability can change; confirm at the retailer before buying.",
    deals,
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/deals") {
      const cache = caches.default;
      const cacheKey = new Request(new URL("/api/deals?filter=v2", url.origin), request);
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      try {
        const payload = await loadDeals();
        const response = Response.json(payload, {
          headers: {
            "cache-control": "public, max-age=1800, s-maxage=21600",
            "access-control-allow-origin": "*",
          },
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (error) {
        return Response.json(
          { error: "Deals feed temporarily unavailable", deals: [] },
          { status: 502, headers: { "cache-control": "no-store" } },
        );
      }
    }
    return env.ASSETS.fetch(request);
  },
};
