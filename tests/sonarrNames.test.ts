// Unit tests for src/arr/sonarrNames.ts (series name from a release title, episode ranges, missing summaries). Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { compressRanges, missingSummary, multiEpisodeLabel, seasonFromRelease, seriesFromRelease } from '../src/arr/sonarrNames.ts';

test('seriesFromRelease takes the name before the season/episode marker', () => {
  assert.equal(seriesFromRelease('Orbital.Station.S02E04.1080p.WEB.h264-MOCK'), 'Orbital Station');
  assert.equal(seriesFromRelease('The Lighthouse Files - S01E03 - Undertow 720p'), 'The Lighthouse Files');
  assert.equal(seriesFromRelease('Night.Ferry.S01.1080p.WEB-DL.DDP5.1-GRP'), 'Night Ferry');
  assert.equal(seriesFromRelease('Some.Show.1x03.HDTV'), 'Some Show');
  assert.equal(seriesFromRelease('no marker here 1080p'), undefined);
  assert.equal(seriesFromRelease('S01E01.Pilot'), undefined);
});

test('seasonFromRelease', () => {
  assert.equal(seasonFromRelease('Night.Ferry.S01.1080p'), 1);
  assert.equal(seasonFromRelease('Orbital.Station.S02E04.1080p'), 2);
  assert.equal(seasonFromRelease('Show.Season.3.Complete'), 3);
  assert.equal(seasonFromRelease('Movie.2009.1080p'), undefined);
});

test('multiEpisodeLabel', () => {
  assert.equal(multiEpisodeLabel('Show.S01E01E02E03.1080p'), 'S01E01-E03');
  assert.equal(multiEpisodeLabel('Show.S01E01-E03.1080p'), 'S01E01-E03');
  assert.equal(multiEpisodeLabel('Show.S01E01-03.1080p'), 'S01E01-E03');
  assert.equal(multiEpisodeLabel('Show.S01E04.1080p'), undefined);
  assert.equal(multiEpisodeLabel('Show.S01.1080p'), undefined);
});

test('compressRanges', () => {
  assert.deepEqual(compressRanges([5, 1, 2, 3, 3, 9]), [[1, 3], [5, 5], [9, 9]]);
});

test('missingSummary', () => {
  const eps = (s: number, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ seasonNumber: s, episodeNumber: from + i }));
  assert.equal(missingSummary(eps(1, 3, 7)), '5 missing · S01E03-E07');
  assert.equal(missingSummary([...eps(2, 3, 3), ...eps(2, 9, 10)]), '3 missing · S02E03, S02E09-E10');
  assert.equal(missingSummary([...eps(1, 1, 6), ...eps(2, 1, 6)]), '12 missing · Seasons 1-2');
  assert.equal(missingSummary([...eps(1, 1, 1), ...eps(3, 4, 4)]), '2 missing · Seasons 1, 3');
  assert.equal(missingSummary([...eps(1, 1, 2), ...eps(1, 4, 4), ...eps(1, 6, 6)]), '4 missing · Season 1');
  assert.equal(missingSummary([{}, {}]), '2 missing');
});
