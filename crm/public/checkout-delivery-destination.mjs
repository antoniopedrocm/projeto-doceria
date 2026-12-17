const text = value => typeof value === 'string' ? value.trim() : '';
const normalized = value => text(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
  .replace(/\b(?:av|avenida)\b/g,'avenida').replace(/\b(?:r|rua)\b/g,'rua')
  .replace(/[^a-z0-9]+/g,' ').trim();

export function addressFromMap(place) {
  const source=place?.addressComponents || place?.address_components || [];
  const get=type=>{
    const c=source.find(item=>item?.types?.includes(type));
    return text(c?.long_name || c?.longText || c?.longName || c?.name || c?.short_name || c?.shortName);
  };
  const formatted=text(place?.formattedAddress || place?.formatted_address);
  return {
    street:get('route') || text(formatted.split(',')[0]),
    number:get('street_number'),
    neighborhood:get('sublocality_level_1') || get('neighborhood') || get('sublocality'),
    city:get('administrative_area_level_2') || get('locality'),
    zip:get('postal_code')
  };
}

export function useMapAddress(draft, candidate, mode) {
  // The pin can offer feedback, not change the buyer's declared delivery address.
  if (mode!=='selection' && (text(draft.street) || text(draft.number) || draft.noNumber)) return draft;
  if (!text(candidate.street)) return draft;
  return {...draft,street:candidate.street, number:candidate.number, noNumber:false,
    neighborhood:candidate.neighborhood || (mode==='selection'?'':draft.neighborhood),
    city:candidate.city || draft.city,zip:candidate.zip || (mode==='selection'?'':draft.zip)};
}

export function destinationNotice(draft, candidate, options={}) {
  if (!candidate?.street) return options.unknown?'O mapa não identificou um endereço neste ponto. Confira o endereço antes de confirmar.':'';
  if (options.suggested) return 'Endereço sugerido pelo mapa: '+[candidate.street,candidate.number].filter(Boolean).join(', ')+'. Confira antes de confirmar.';
  const mismatch=(a,b)=>!!(normalized(a)&&normalized(b)&&normalized(a)!==normalized(b));
  if (!mismatch(draft.street,candidate.street) && !(!draft.noNumber && mismatch(draft.number,candidate.number))) return '';
  const describe=(value,number)=>[text(value.street), number && text(value.number)].filter(Boolean).join(', ');
  return 'O marcador indica '+describe(candidate,true)+', diferente do endereço informado ('+
    describe(draft,!draft.noNumber)+'). O endereço informado foi mantido. Ajuste o pino ou confirme o endereço e aguarde a validação.';
}

export function buildGuestDeliveryAddress(draft) {
  const street=text(draft.street),number=draft.noNumber?'S/N':text(draft.number),
    neighborhood=text(draft.neighborhood),city=text(draft.city);
  if (!street || !number || !neighborhood || !city) return '';
  const complement=text(draft.complement),reference=text(draft.reference),zip=text(draft.zip),nickname=text(draft.nickname);
  let address=street+', '+number+(complement?' - '+complement:'')+(reference?' - Ref: '+reference:'')+
    ', '+neighborhood+', '+city+(zip?' - CEP: '+zip:'');
  if (nickname) address+=' ('+nickname+')';
  return address;
}

export function sameDeliveryPoint(a,b) {
  return !!(a && b && Number.isFinite(a.lat) && Number.isFinite(a.lng) &&
    Number.isFinite(b.lat) && Number.isFinite(b.lng) && Math.abs(a.lat-b.lat)<0.000001 && Math.abs(a.lng-b.lng)<0.000001);
}

export function verifiedQuoteRequest(address, point, token) {
  if (!text(address) || typeof token !== 'string' || !token ||
      !point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng) ||
      Math.abs(point.lat)>90 || Math.abs(point.lng)>180) {
    throw new Error('Confira o endereço e confirme o local antes de calcular o frete final.');
  }
  return {clienteEndereco:address,deliveryPoint:{lat:point.lat,lng:point.lng},checkoutIdentityToken:token};
}

export function createDestinationQuoteFlow() {
  let generation=0, pending=false, accepted=null;
  return {
    get pending(){return pending;},
    invalidate(){generation++; pending=false; accepted=null;},
    accepted(address,point){return accepted?.address===address && sameDeliveryPoint(accepted.point,point);},
    async verify({address, point, invoke, onStart, isCurrent=()=>true, onSuccess, onError, onFinish}) {
      if (pending) return;
      const turn=++generation;
      const snapshot={address,point:{...point}};
      accepted=null;
      pending=true;
      try {
        onStart?.();
        const quote=await invoke(snapshot);
        if (turn!==generation || !isCurrent()) return;
        onSuccess?.(quote);
        accepted=snapshot;
        return quote;
      } catch(error) {
        if (turn===generation && isCurrent()) onError?.(error);
      } finally {
        if (turn===generation) {
          pending=false;
          onFinish?.();
        }
      }
    }
  };
}
