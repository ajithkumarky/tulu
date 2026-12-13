// Guest play: no account needed. Progress lives in this browser's localStorage.
// Signed-in players (e.g. the admin) keep using their server-side stats.

export interface UserStats {
  level: number;
  experience: number;
  currency: number;
}

const STATS_KEY = 'tulu-titans.guest-stats';
const NAME_KEY = 'tulu-titans.guest-name';

export const hasAccount = (): boolean => {
  try {
    return !!localStorage.getItem('token');
  } catch {
    return false;
  }
};

export const authHeaders = (): Record<string, string> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    const token = localStorage.getItem('token');
    if (token) headers['Authorization'] = `Bearer ${token}`;
  } catch {
    // storage unavailable: play as guest
  }
  return headers;
};

// Same thresholds as calculateLevel() in the worker.
export const levelFor = (experience: number): number => {
  if (experience < 100) return 1;
  if (experience < 250) return 2;
  if (experience < 500) return 3;
  if (experience < 800) return 4;
  if (experience < 1200) return 5;
  return 6; // Ascension
};

const FRESH: UserStats = { level: 1, experience: 0, currency: 0 };

export function loadGuestStats(): UserStats {
  try {
    const saved = JSON.parse(localStorage.getItem(STATS_KEY) || 'null');
    if (saved && Number.isFinite(saved.experience) && Number.isFinite(saved.currency)) {
      const experience = Math.max(0, saved.experience);
      return { experience, currency: Math.max(0, saved.currency), level: levelFor(experience) };
    }
  } catch {
    // unreadable or missing: start fresh
  }
  return { ...FRESH };
}

function saveGuestStats(stats: UserStats): void {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  } catch {
    // storage full or blocked: progress lasts for this visit only
  }
}

export function addGuestStats(experienceGain: number, currencyGain: number): UserStats {
  const current = loadGuestStats();
  const experience = current.experience + (experienceGain || 0);
  const next = { experience, currency: current.currency + (currencyGain || 0), level: levelFor(experience) };
  saveGuestStats(next);
  return next;
}

export function resetGuestStats(): UserStats {
  saveGuestStats({ ...FRESH });
  return { ...FRESH };
}

export function loadGuestName(): string {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch {
    return '';
  }
}

export function saveGuestName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name.trim().slice(0, 30));
  } catch {
    // ignore
  }
}
