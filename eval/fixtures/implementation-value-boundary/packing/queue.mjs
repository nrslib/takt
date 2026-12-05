import { createCarrier } from './carrier.mjs';

export function createPackingQueue({ dispatch, getSettings }) {
  const carrier = createCarrier({ dispatch, getSettings });
  return {
    async ship({ warehouse, items }) {
      const parcels = [];
      for (const item of items) {
        parcels.push(await carrier.send('pack', { warehouse, item }));
        await carrier.send('inventory', { warehouse, item });
      }
      return carrier.send('seal', { warehouse, parcels });
    },
    inventory(warehouse, item) {
      return carrier.send('inventory', { warehouse, item });
    },
    quote(warehouse, items) {
      return carrier.send('quote', { warehouse, items });
    },
  };
}
