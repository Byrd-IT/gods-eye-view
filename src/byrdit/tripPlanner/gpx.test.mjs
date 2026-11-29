import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeEntities, depthFromText, parseGpxWaypoints } from './gpx.js';

const GPX = `<?xml version="1.0"?><gpx version="1.1">
<wpt lat="29.994218" lon="-87.746691">
  <name>Tank 54</name>
  <desc>Structure: Tank. Depth (ft) 96. Year 1994</desc>
</wpt>
<wpt lat="29.994600" lon="-87.717500">
  <name><![CDATA[Sparkman &amp; co]]></name>
  <cmt>Depth: 95 ft</cmt>
</wpt>
<wpt lat="29.99" lon="-87.70"><name>No depth here</name></wpt>
<wpt lat="999" lon="-87.70"><name>Bad point</name></wpt>
<trkpt lat="29.99" lon="-87.71"><name>Not a waypoint</name></trkpt>
</gpx>`;

test('waypoints become marks and tracks are ignored', () => {
  const marks = parseGpxWaypoints(GPX);
  assert.equal(marks.length, 3, 'the out-of-range point and the track point are dropped');
  assert.equal(marks[0].name, 'Tank 54');
  assert.deepEqual(marks[0].coord, [-87.746691, 29.994218]);
  assert.equal(marks[0].depthFt, 96);
  assert.equal(marks[0].struct, 'Tank');
  assert.equal(marks[0].year, '1994');
  assert.equal(marks[1].name, 'Sparkman & co');
  assert.equal(marks[1].depthFt, 95);
  assert.equal(marks[2].depthFt, null);
});

test('a depth is only read when the text says depth', () => {
  assert.equal(depthFromText('Depth (ft) 92'), 92);
  assert.equal(depthFromText('depth: 103 ft'), 103);
  assert.equal(depthFromText('97 ft of water'), null);
  assert.equal(depthFromText(''), null);
});

test('entities are decoded once, tags stripped', () => {
  assert.equal(decodeEntities('a &amp; b &lt;c&gt; <b>d</b>'), 'a & b <c> d');
  assert.equal(decodeEntities('&#65;&#x42;'), 'AB');
});

test('a numeric entity that names no code point is dropped, not thrown', () => {
  // A hand-made export can carry &#xD800; or a number past U+10FFFF;
  // String.fromCodePoint() throws on both, which would abort the whole parse.
  assert.equal(decodeEntities('ok &#xD800; &#1114112; &#x110000; end'), 'ok end');
  assert.doesNotThrow(() => decodeEntities('&#99999999999999999999;'));
  assert.doesNotThrow(() =>
    parseGpxWaypoints(
      '<gpx><wpt lat="29.9" lon="-87.7"><name>&#xD800;bad</name></wpt></gpx>',
    ),
  );
});

test('a DOCTYPE with an entity declaration is never expanded', () => {
  const bombs = `<?xml version="1.0"?><!DOCTYPE gpx [
    <!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">
  ]><gpx><wpt lat="29.9" lon="-87.7"><name>&lol2; Tank</name></wpt></gpx>`;
  const marks = parseGpxWaypoints(bombs);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].name, '&lol2; Tank', 'the entity stays literal text');
});

test('an empty file yields no marks', () => {
  assert.deepEqual(parseGpxWaypoints(''), []);
  assert.deepEqual(parseGpxWaypoints(null), []);
});
