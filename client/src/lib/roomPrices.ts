export const OLD_ROOM_PRICES: Record<string, number> = {
  "206": 45000,
  "204": 35000,
  "101": 25000,
  "102": 25000,
  "201": 25000,
  "202": 25000,
  "203": 25000,
  "205": 25000,
  "103": 18000,
};

export const CURRENT_ROOM_PRICES: Record<string, number> = {
  "206": 50000,
  "204": 40000,
  "101": 30000,
  "102": 30000,
  "201": 30000,
  "202": 30000,
  "203": 30000,
  "205": 30000,
  "103": 25000,
};

export const PRICE_INCREASE_DATE = "2026-11-17";

export function getNightlyRate(roomId: string, checkIn: string) {
  const prices =
    checkIn && checkIn < PRICE_INCREASE_DATE
      ? OLD_ROOM_PRICES
      : CURRENT_ROOM_PRICES;

  return prices[roomId] ?? 30000;
}