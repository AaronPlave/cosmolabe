// Keep significant sub-millisecond digits and the archive’s time system, including leap seconds.
export function formatArchiveTime(time: string, system: string): string {
  const calendar = time.trim().replace(/Z$/i, '').replace('T', ' ').replace(/(\.\d{3,}?)0+$/, '$1');
  return `${calendar} ${system}`;
}

export function formatObservationResolution(km: number): string {
  const value = km >= 1 ? km : km * 1000;
  return `${value.toLocaleString('en-US', { maximumSignificantDigits: 4 })} ${km >= 1 ? 'km' : 'm'}/px`;
}
