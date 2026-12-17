// Public projection only. An enabled delivery option still requires server readiness.
export function fulfillmentBanner(config) {
  if(config.delivery?.available===true)return '';
  return config.pickup?.enabled===true?'Entrega indisponível. Retirada disponível.':'Entrega e retirada indisponíveis no momento.';
}

export function guestFulfillmentOptions(config) {
  const options = [];
  if (config.delivery?.available === true) options.push('delivery');
  if (config.pickup?.enabled === true) options.push('pickup');
  return options;
}

export function syncGuestFulfillmentOptions(select, config) {
  const available = guestFulfillmentOptions(config);
  const previous = select.value;
  for (const option of select.options) {
    option.disabled = !available.includes(option.value);
    option.hidden = option.disabled;
  }
  select.value = available.includes(previous) ? previous : available[0] || '';
  return select.value !== previous;
}
