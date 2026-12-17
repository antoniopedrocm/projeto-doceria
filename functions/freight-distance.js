/* global globalThis:readonly */
const {URL, URLSearchParams} = require('node:url');
const {GoogleAuth} = require('google-auth-library');
const {validateFreightCoordinates} = require('./freight-core');

const freightError = (httpStatus, code, message) => Object.assign(new Error(message), {httpStatus, code});
const invalidDestination = () => freightError(409, 'FREIGHT_INVALID', 'Confira se o ponto no mapa corresponde ao endereço de entrega e confirme novamente.');
const unavailable = () => freightError(503, 'FREIGHT_UNAVAILABLE', 'Não foi possível verificar o frete. Tente novamente.');

const routesEndpoint = 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix';
const routesAuth = new GoogleAuth({scopes: ['https://www.googleapis.com/auth/cloud-platform']});

async function getRoutesCredentials() {
  const client = await routesAuth.getClient();
  const {token} = await client.getAccessToken();
  return {token, projectId: await routesAuth.getProjectId()};
}

async function routesDistanceMeters({origin, address, point, fetch, getCredentials}) {
  const {token, projectId} = await getCredentials();
  if (!token || !projectId) throw unavailable();
  const response = await fetch(routesEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Goog-User-Project': projectId,
      'X-Goog-FieldMask': 'originIndex,destinationIndex,status,condition,distanceMeters',
    },
    signal: globalThis.AbortSignal.timeout(8000),
    body: JSON.stringify({
      origins: [{waypoint: {location: {latLng: {latitude: origin.lat, longitude: origin.lng}}}}],
      destinations: [{waypoint: point ? {location: {latLng: {latitude: point.lat, longitude: point.lng}}} : {address}}],
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
      languageCode: 'pt-BR',
      regionCode: 'BR',
    }),
  });
  if (!response.ok) throw unavailable();
  const data = await response.json();
  if (!Array.isArray(data) || data.length !== 1) throw unavailable();
  const [element] = data;
  if (!element || (element.originIndex ?? 0) !== 0 || (element.destinationIndex ?? 0) !== 0) throw unavailable();
  if (element.condition === 'ROUTE_NOT_FOUND' || element.status?.code === 5) throw invalidDestination();
  if (element.condition !== 'ROUTE_EXISTS' || (element.status?.code ?? 0) !== 0) throw unavailable();
  return element.distanceMeters;
}

async function legacyDistanceMeters({origin, address, point, apiKey, fetch}) {
  if (!apiKey) throw unavailable();
  const url = new URL('https://maps.googleapis.com/maps/api/distancematrix/json');
  url.search = new URLSearchParams({origins: `${origin.lat},${origin.lng}`, destinations: point ? `${point.lat},${point.lng}` : address,
    mode: 'driving', units: 'metric', language: 'pt-BR', region: 'br', key: apiKey}).toString();
  const response = await fetch(url.href, {redirect: 'error', signal: globalThis.AbortSignal.timeout(8000)});
  const data = await response.json();
  const element = data.rows?.[0]?.elements?.[0];
  if (response.ok && data.status === 'OK' && ['ZERO_RESULTS', 'NOT_FOUND'].includes(element?.status)) {
    throw invalidDestination();
  }
  if (!response.ok || data.status !== 'OK' || data.rows?.length !== 1 ||
      data.rows[0].elements?.length !== 1 || element?.status !== 'OK') throw unavailable();
  return element.distance?.value;
}

const geocodeEndpoint = 'https://geocode.googleapis.com/v4/geocode';
const premises = new Set(['street_address', 'premise', 'subpremise']);
const road = new Set(['route']);
const destinationFieldMask = [
  'results.placeId', 'results.types', 'results.granularity',
  'results.addressComponents',
].join(',');

function geocodeCandidates(results, type) {
  return results.filter(result => result?.types?.some(value => type.has(value)));
}

function geocodePlace(matches) {
  if (!matches.length || !matches[0].placeId ||
      !matches.every(result => typeof result.placeId === 'string' && result.placeId === matches[0].placeId)) return null;
  return matches[0];
}

function postalText(value) {
  return typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
}

function postalComponent(result, type, field = 'longText') {
  if (!Array.isArray(result.addressComponents)) return '';
  const matches = result.addressComponents.filter(part => Array.isArray(part?.types) && part.types.includes(type));
  const value = matches.length === 1 ? matches[0][field] : null;
  return postalText(value);
}

function houseNumber(result) {
  const value = postalComponent(result, 'street_number');
  // Ambiguous designators, ranges and absent numbers cannot prove a different house number.
  return /^\d+$/u.test(value) ? value.replace(/^0+(?=\d)/u, '') : '';
}

function brazilianPostalSignature(result) {
  if (result.granularity !== 'ROOFTOP' || !result.types.includes('street_address') || result.types.includes('subpremise')) return null;
  const street = postalComponent(result, 'route');
  const number = houseNumber(result);
  const municipality = postalComponent(result, 'administrative_area_level_2');
  const locality = postalComponent(result, 'locality');
  const state = postalComponent(result, 'administrative_area_level_1', 'shortText');
  const country = postalComponent(result, 'country', 'shortText');
  const zip = postalComponent(result, 'postal_code');
  if (!street || !number || !(municipality || locality) || !/^[a-z]{2}$/u.test(state) ||
      country !== 'br' || !/^\d{5}-?\d{3}$/u.test(zip)) return null;
  return {key: JSON.stringify([street, number, municipality || locality, state, country, zip.replace('-', '')]), street, number};
}

function confirmsNumberedPrimary(address, forward, reverse) {
  // Geocoding can return multiple nearby premises for one point. Never use an
  // intersection of IDs, a secondary hit, or distance to choose the destination.
  if (forward.length !== 1 || reverse.length < 2) return false;
  const [expected] = forward;
  const [primary, ...neighbors] = reverse;
  const validId = id => typeof id === 'string' && id.length > 0 && id === id.trim();
  if (!validId(expected.placeId) || primary.placeId !== expected.placeId) return false;
  const canonical = brazilianPostalSignature(expected);
  const atPin = brazilianPostalSignature(primary);
  if (!canonical || !atPin || canonical.key !== atPin.key) return false;
  // Bind this narrow recovery case to the buyer's explicit street and number.
  // Other formats (including an ambiguous number/complement) keep the strict path only.
  const declared = /^([^,]+),\s*(\d+)\s*,/u.exec(address.trim());
  if (!declared || postalText(declared[1]) !== canonical.street ||
      declared[2].replace(/^0+(?=\d)/u, '') !== canonical.number) return false;
  return neighbors.every(neighbor => {
    if (!validId(neighbor.placeId) || neighbor.placeId === expected.placeId) return false;
    const number = houseNumber(neighbor);
    return !!number && number !== canonical.number;
  });
}

async function validateDeliveryDestination({address, point, getCredentials = getRoutesCredentials,
  fetch = (...args) => globalThis.fetch(...args)}) {
  if (point == null) return null;
  if (typeof address !== 'string' || !address.trim() || address.length > 1000 || /[|\r\n]/.test(address)) {
    throw invalidDestination();
  }
  const location = checkedPoint(point);
  try {
    const {token, projectId} = await getCredentials();
    if (!token || !projectId) throw unavailable();
    const signal = globalThis.AbortSignal.timeout(8000);
    const lookup = async path => {
      const response = await fetch(geocodeEndpoint + path + '?languageCode=pt-BR&regionCode=BR', {
        headers: {
          Authorization: 'Bearer ' + token,
          'X-Goog-User-Project': projectId,
          'X-Goog-FieldMask': destinationFieldMask,
        },
        redirect: 'error',
        signal,
      });
      if (!response.ok) throw unavailable();
      const data = await response.json();
      return data.results || [];
    };
    const byAddress = await lookup('/address/' + encodeURIComponent(address.trim()));
    const byPoint = await lookup('/location/' + location.lat + ',' + location.lng);
    // Compare the primary premise in each direction. A different entrance can
    // resolve to the same place ID without having the same coordinates.
    // Addresses explicitly without a house number must resolve to the same road.
    const types = /,\s*s\s*\/\s*n(?=\s*[-,]|\s*$)/iu.test(address) ? road : premises;
    const forward = geocodeCandidates(byAddress, types);
    const reverse = geocodeCandidates(byPoint, types);
    const addressPlace = geocodePlace(forward);
    const pointPlace = geocodePlace(reverse);
    const strictMatch = addressPlace && addressPlace.placeId === pointPlace?.placeId;
    if (!strictMatch && !(types === premises && confirmsNumberedPrimary(address, forward, reverse))) throw invalidDestination();
    return {address: address.trim(), point: location};
  } catch (error) {
    if (error.code === 'FREIGHT_INVALID' || error.code === 'FREIGHT_UNAVAILABLE') throw error;
    throw unavailable();
  }
}

function checkedPoint(point) {
  if (typeof point.lat !== 'number' || typeof point.lng !== 'number') throw invalidDestination();
  try { return validateFreightCoordinates(point); } catch { throw invalidDestination(); }
}

// The origin is the store configuration. Older checkout versions may supply only an address.
// The runtime chooses the provider for all stores. An error never calls a second provider.
async function resolveFreightDistance({config, address, point, provider = process.env.FREIGHT_DISTANCE_PROVIDER ?? 'routes',
  apiKey = process.env.GOOGLE_MAPS_SERVER_API_KEY, getCredentials = getRoutesCredentials,
  fetch = (...args) => globalThis.fetch(...args)} = {}) {
  if (point == null && (typeof address !== 'string' || !address.trim() || address.length > 1000 || /[|\r\n]/.test(address))) {
    throw invalidDestination();
  }
  const origin = validateFreightCoordinates(config);
  const destination = point == null ? null : checkedPoint(point);
  try {
    const request = {origin, address: typeof address === 'string' ? address.trim() : undefined, point: destination, fetch};
    let meters;
    if (provider === 'routes') meters = await routesDistanceMeters({...request, getCredentials});
    else if (provider === 'legacy') meters = await legacyDistanceMeters({...request, apiKey});
    else throw unavailable();
    if (!Number.isSafeInteger(meters) || meters < 0) throw unavailable();
    return meters / 1000;
  } catch (error) {
    if (error.code === 'FREIGHT_INVALID' || error.code === 'FREIGHT_UNAVAILABLE') throw error;
    // Provider URLs, credentials, addresses and raw errors remain private.
    throw unavailable();
  }
}

module.exports = {resolveFreightDistance, validateDeliveryDestination};
