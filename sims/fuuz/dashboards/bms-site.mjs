/*
 * bms-site.mjs: the site context behind the BMS dashboard's Site section (map, observed weather, forecast, news).
 * Every request goes out from the Fuuz cloud through HTTP connections (Integration > Connections, HTTP connector);
 * the dashboard page itself makes no requests:
 *
 *   simsBmsNws         https://api.weather.gov          US National Weather Service: /points, station list, latest
 *                                                         observation, 7-day forecast (keyless; asks for a User-Agent)
 *   simsBmsGoogleNews  https://news.google.com          Google News RSS search (keyless), parsed with xmlToJson
 *   simsBmsOsmTiles    https://tile.openstreetmap.org   OpenStreetMap map tiles (keyless; attribution shown on the map)
 *
 *   screen: hidden site form -- $executeFlow("simsBmsSiteContext", SITE) -> field simsSite, reloaded every 10 min
 *   flow:   request -> whitelist -> NWS points -> NWS stations + forecast -> NWS latest observation
 *           -> Google News RSS -> xmlToJson -> OSM tiles (binary, base64) -> response { data: { site } }
 * Each integrate node returns errors instead of throwing (returnErrors), so one source being down leaves the others.
 */
export const SITE_FLOW = 'simsBmsSiteContext';
export const SITE_CONNECTIONS = ['simsBmsNws', 'simsBmsGoogleNews', 'simsBmsOsmTiles'];
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };

/* OSM slippy-map tiles: a 2x2 block around the site, and where the site sits inside it (px) */
export function tilesFor(lat, lon, z = 15) {
  const n = 2 ** z;
  const fx = (lon + 180) / 360 * n;
  const r = lat * Math.PI / 180;
  const fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  const x0 = Math.floor(fx - 0.5), y0 = Math.floor(fy - 0.5);
  const tiles = [];
  for (let dy = 0; dy < 2; dy++) { for (let dx = 0; dx < 2; dx++) { tiles.push({ dx, dy, path: `/${z}/${x0 + dx}/${y0 + dy}.png` }); } }
  return { z, tiles, marker: { x: Math.round((fx - x0) * 256), y: Math.round((fy - y0) * 256) } };
}

/* the dashboard's site: fixed for the simulated building (ACME Columbus, Building 1) */
export const BMS_SITE = { name: 'ACME Columbus · Building 1', address: 'Columbus, Ohio', lat: 39.9612, lon: -82.9988, news: 'Columbus Ohio', topics: 'HVAC energy efficiency' };
export const sitePayload = (s = BMS_SITE) => ({ lat: s.lat, lon: s.lon, news: s.news, topics: s.topics, map: tilesFor(s.lat, s.lon, 15) });

/* inputs: numbers clamped, the search terms reduced to letters, digits and spaces, tile paths matched exactly */
const WHITELIST = `(
  $num := function($v, $lo, $hi, $d) { $type($v) = "number" ? ($v < $lo ? $lo : ($v > $hi ? $hi : $v)) : $d };
  $txt := function($v, $d) { $type($v) = "string" ? $substring($replace($v, /[^A-Za-z0-9 ]/, ""), 0, 60) : $d };
  $lat := $num($.lat, -90, 90, ${BMS_SITE.lat}); $lon := $num($.lon, -180, 180, ${BMS_SITE.lon});
  {
    "lat": $round($lat, 4), "lon": $round($lon, 4),
    "news": $txt($.news, "${BMS_SITE.news}"), "topics": $txt($.topics, ""),
    "map": {
      "z": $num($.map.z, 3, 18, 15),
      "marker": { "x": $num($.map.marker.x, 0, 512, 256), "y": $num($.map.marker.y, 0, 512, 256) },
      "tiles": [$filter($.map.tiles, function($t) { $type($t.path) = "string" and $contains($t.path, /^\\/[0-9]{1,2}\\/[0-9]{1,7}\\/[0-9]{1,7}\\.png$/) })[[0..3]].{
        "dx": $num(dx, 0, 1, 0), "dy": $num(dy, 0, 1, 0), "path": path }]
    },
    "errors": []
  }
)`;

/* the HTTP connector's input is an array of requests; its output an array of responses (or errors with returnErrors) */
const first = 'function($r) { $type($r) = "array" ? $r[0] : $r }';
const pathOf = url => `$substringAfter(${url}, "https://api.weather.gov")`;
const keep = (key, expr) => `$merge([$state.context, { "${key}": ${expr} }])`;

export function siteFlow() {
  const integrate = (id, name, connection, request, next) => ({
    id, name, type: 'integrateV2', logging: LOG,
    data: { connectionNameTransform: JSON.stringify(connection), requestTransform: request, responseTransform: '$', returnErrors: true, degreeOfParallelism: 4, nextNodes: [next] }
  });
  const save = (id, name, expr, next) => ({ id, name, type: 'setContext', logging: LOG, data: { transform: expr, nextNodes: [next] } });
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Whitelist Site Inputs', type: 'setContext', logging: LOG, data: { transform: WHITELIST, nextNodes: ['pts'] } },
    integrate('pts', 'NWS Point Lookup', 'simsBmsNws',
      '[{ "method": "get", "path": "/points/" & $string($state.context.lat) & "," & $string($state.context.lon), "responseType": "json" }]', 'ptsSave'),
    save('ptsSave', 'Keep Point', keep('points', `(${first})($)`), 'wx'),
    integrate('wx', 'NWS Stations and Forecast', 'simsBmsNws', `(
      $p := $state.context.points.properties;
      [
        { "method": "get", "path": ${pathOf('$p.observationStations')}, "responseType": "json" },
        { "method": "get", "path": ${pathOf('$p.forecast')}, "responseType": "json" }
      ]
    )`, 'wxSave'),
    save('wxSave', 'Keep Stations and Forecast', keep('wx', '$'), 'obs'),
    integrate('obs', 'NWS Latest Observation', 'simsBmsNws', `(
      $st := $state.context.wx[0].features[0].properties.stationIdentifier;
      [{ "method": "get", "path": "/stations/" & ($st ? $st : "KCMH") & "/observations/latest", "responseType": "json" }]
    )`, 'obsSave'),
    save('obsSave', 'Keep Observation', keep('obs', `(${first})($)`), 'news'),
    integrate('news', 'Google News RSS', 'simsBmsGoogleNews', `(
      $q := $state.context.news & ($state.context.topics ? " OR " & $state.context.topics : "");
      [{ "method": "get", "path": "/rss/search?q=" & $encodeUrlComponent($q) & "&hl=en-US&gl=US&ceid=US:en", "responseType": "text" }]
    )`, 'xml'),
    { id: 'xml', name: 'News RSS to JSON', type: 'xmlToJson', logging: LOG,
      data: { inputTransform: `(${first})($)`, attributeKeyTransform: '"$"', charKeyTransform: '"_"', enableAdvancedConfiguration: false, nextNodes: ['newsSave'] } },
    save('newsSave', 'Keep News', keep('rss', '$'), 'tiles'),
    integrate('tiles', 'OpenStreetMap Tiles', 'simsBmsOsmTiles',
      '[$state.context.map.tiles.{ "method": "get", "path": path, "responseType": "binary" }]', 'out'),
    { id: 'out', name: 'Shape Site Context', type: 'transform', logging: LOG, data: { transform: SHAPE, nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": { "site": $string($) } }', nextNodes: [] } }
  ] };
}

/* the one object the dashboard reads (field simsSite); raw keeps the response shapes while this is being proven */
const SHAPE = `(
  $c := $state.context;
  $p := $c.points.properties;
  $o := $c.obs.properties;
  $f := ($c.wx[1]).properties.periods;
  $items := $c.rss.rss.channel.item;
  $items := $type($items) = "array" ? $items : ($items ? [$items] : []);
  $cToF := function($v) { $type($v) = "number" ? $round($v * 1.8 + 32, 1) : null };
  $tiles := $type($) = "array" ? $ : [$];
  {
    "fetchedAt": $now(),
    "location": { "lat": $c.lat, "lon": $c.lon, "city": $p.relativeLocation.properties.city, "state": $p.relativeLocation.properties.state, "timeZone": $p.timeZone, "office": $p.gridId },
    "observation": $o ? {
      "station": $o.station ? $substringAfter($o.station, "/stations/") : null, "time": $o.timestamp, "text": $o.textDescription,
      "tempF": $cToF($o.temperature.value), "dewpointF": $cToF($o.dewpoint.value), "rh": $type($o.relativeHumidity.value) = "number" ? $round($o.relativeHumidity.value, 0) : null,
      "windMph": $type($o.windSpeed.value) = "number" ? $round($o.windSpeed.value * 0.621371, 0) : null, "windDir": $o.windDirection.value,
      "pressureInHg": $type($o.barometricPressure.value) = "number" ? $round($o.barometricPressure.value / 3386.39, 2) : null
    } : null,
    "forecast": [$f[[0..6]].{ "name": name, "day": isDaytime, "tempF": temperature, "wind": windSpeed & " " & windDirection, "short": shortForecast, "rain": probabilityOfPrecipitation.value }],
    "news": [$items[[0..7]].{ "title": $type(title) = "string" ? title : title._, "link": link, "time": pubDate, "source": $type(source) = "string" ? source : source._ }],
    "map": { "z": $c.map.z, "marker": $c.map.marker, "attribution": "© OpenStreetMap contributors",
      "tiles": [$map($c.map.tiles, function($t, $i) { { "dx": $t.dx, "dy": $t.dy, "png": $type($tiles[$i]) = "string" ? $tiles[$i] : null } })] },
    "errors": $append($append($c.points.error ? ["NWS point: " & $string($c.points.error.message)] : [], $c.obs.error ? ["NWS observation: " & $string($c.obs.error.message)] : []), $type($c.rss) = "object" and $not($exists($c.rss.rss)) ? ["News: no RSS channel"] : []),
    "raw": { "points": $type($c.points), "wx": $type($c.wx), "obs": $type($c.obs), "rss": $keys($c.rss), "tiles": $type($), "tile0": $type($tiles[0]) = "string" ? $substring($tiles[0], 0, 40) : $tiles[0] }
  }
)`;
