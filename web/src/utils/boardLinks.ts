import { BoardCustomLink } from '../types/meeting';

export function detailNodeKey(cardId: string, details: string[], index: number): string {
  const value = details[index];
  const occurrence = details.slice(0, index).filter((item) => item === value).length;
  return `detail:${encodeURIComponent(cardId)}:${encodeURIComponent(value ?? '')}:${occurrence}`;
}

export function linkEndpoints(link: BoardCustomLink): [string, string] {
  return [link.fromNodeKey ?? `card:${link.fromCardId}`, link.toNodeKey ?? `card:${link.toCardId}`];
}

export function linkCardId(key: string): string {
  if (key.startsWith('card:')) return key.slice(5);
  if (key.startsWith('detail:')) {
    try { return decodeURIComponent(key.split(':')[1] ?? ''); } catch { return ''; }
  }
  return '';
}
