export const publicFeedTimeoutMs = 18_000;

const feeds = {
  usgs: {
    url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson',
    normalize(feed) {
      const item = feed.features[0];
      if (!item?.id || !Number.isInteger(item.properties.updated) || !item.properties.title) throw Error('Invalid USGS sample');
      return [`${item.id}:${item.properties.updated}`, `${item.properties.title}\n${item.properties.url}`];
    },
  },
  github: {
    url: 'https://api.github.com/repos/nodejs/node/events?per_page=1',
    normalize(events) {
      const item = events[0];
      if (!item?.id || !item.type || !item.repo?.name || !item.created_at) throw Error('Invalid GitHub sample');
      return [item.id, `${item.type} ${item.repo.name} ${item.created_at}`];
    },
  },
};

export async function readPublicFeed(source, signal) {
  if (!Object.hasOwn(feeds, source)) throw Error('Unknown public feed');
  const feed = feeds[source];
  try {
    const response = await fetch(feed.url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(publicFeedTimeoutMs)]), redirect: 'error',
      headers: { 'User-Agent': 'Personal-Agent-gateway-verification', Accept: 'application/json' },
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const [key, text] = feed.normalize(await response.json());
    return { source, key, text };
  } catch (error) {
    throw new Error(`Public feed ${source}: ${error.message}`, { cause: error });
  }
}

export function publicFeedInput({ source, key, text }) {
  return {
    participantRef: `subscription-${source}`, sourceMessageKey: `${source}:${key}`,
    replyRoute: { conversationRef: `${source}-public-feed`, replyToRef: key }, text, refs: [],
  };
}
