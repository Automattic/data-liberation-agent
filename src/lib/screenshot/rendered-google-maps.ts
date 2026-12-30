/** Shared by runtime ownership discovery and clone cleanup (also runs in-page). */
export function isGoogleMapHost(element: Element): boolean {
  return element.matches(
    ':not(html,body,main,header,footer,nav,aside,[role="main"],[role="banner"],[role="navigation"],[role="contentinfo"],[role="complementary"]):has(> div:not([id]):not([class]) > .gm-style)',
  ) && element.querySelectorAll('.gm-style').length === 1;
}

/**
 * Maps owns its style root and the contents of a verified host. Probes ask this
 * of every element after every press, so it starts from the maps the document
 * holds (usually none): a host is always its map's grandparent.
 */
export function isGoogleMapRuntimeOwned(element: Element, isHost: (element: Element) => boolean): boolean {
  if (element.closest('.gm-style')) return true;
  for (const map of (element.getRootNode() as ParentNode).querySelectorAll('.gm-style')) {
    const host = map.parentElement?.parentElement;
    if (host?.contains(element) && isHost(host)) return true;
  }
  return false;
}

/**
 * Runs inside the page during serialization. Google Maps JS paints temporary
 * tiles and controls, whose event handlers cannot survive portable HTML. Its
 * own view link is durable evidence of the map's centre, zoom and language.
 * Port only that observed view, on the clone, so later source probes keep the
 * original live map. Maps without an unambiguous location remain untouched.
 * All helpers stay inside this function so its browser copy is self-contained.
 */
export function portRenderedGoogleMaps(
  source: Document,
  snapshot: HTMLElement,
  evidenceAttributes: { src: string; width: string; height: string },
  isHost: (element: Element) => boolean,
): void {
  const maps = source.querySelectorAll('.gm-style');
  const copies = snapshot.querySelectorAll('.gm-style');
  let ported = false;
  // An embed takes no map style. A tile's address carries the site's own, base64
  // encoded; a rule without a feature or element selector applies to the whole map.
  const isGrayscale = (map: Element): boolean => [...map.querySelectorAll('img[src*="/maps/vt?"]')].some(tile =>
    [...(tile.getAttribute('src') ?? '').matchAll(/!2z([\w-]+)/g)].some(match => {
      try {
        return atob(match[1]!.replace(/-/g, '+').replace(/_/g, '/')).split(',')
          .some(rule => rule.split('|').includes('p.s:-100') && !/(?:^|\|)s\./.test(rule));
      } catch {
        return false;
      }
    }));
  for (let index = 0; index < maps.length; index++) {
    const map = maps[index]!;
    const copy = copies[index];
    const markerEvidence = map.getAttribute('data-blocks-engine-capture-google-map-marker');
    copy?.removeAttribute('data-blocks-engine-capture-google-map-marker');
    const bounds = map.getBoundingClientRect();
    if (!copy || bounds.width <= 0 || bounds.height <= 0 || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) continue;
    if (typeof map.checkVisibility === 'function' && !map.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
    let embed: URL | undefined;
    for (const link of map.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      let view: URL;
      try { view = new URL(link.href); } catch { continue; }
      if (view.protocol !== 'https:' || !['maps.google.com', 'www.google.com', 'google.com'].includes(view.hostname) || !/^\/maps\/?$/.test(view.pathname)) continue;
      const coordinates = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(view.searchParams.get('ll') ?? '');
      if (!coordinates) continue;
      const lat = Number(coordinates[1]);
      const lng = Number(coordinates[2]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
      const candidate = new URL('https://maps.google.com/maps');
      // ll is the viewport centre, not a marker. q would invent a pin there.
      // Keep the observed precision instead of manufacturing a rounded point.
      candidate.searchParams.set('ll', coordinates[0]);
      const zoom = view.searchParams.get('z');
      if (zoom !== null && (!/^\d+(?:\.\d+)?$/.test(zoom) || Number(zoom) > 30)) continue;
      if (zoom !== null) candidate.searchParams.set('z', zoom);
      const mapType = view.searchParams.get('t');
      if (mapType && /^[mkph]$/.test(mapType)) candidate.searchParams.set('t', mapType);
      const language = view.searchParams.get('hl');
      if (language && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(language)) candidate.searchParams.set('hl', language);
      candidate.searchParams.set('output', 'embed');
      // Conflicting view links are not sufficient evidence to choose one map.
      if (embed && embed.href !== candidate.href) { embed = undefined; break; }
      embed = candidate;
    }
    if (!embed) continue;
    if (markerEvidence) {
      try {
        const marker: unknown = JSON.parse(markerEvidence);
        const {lat,lng} = marker as {lat?:unknown;lng?:unknown};
        if (typeof lat === 'string' && typeof lng === 'string' && /^-?\d+(?:\.\d+)?$/.test(lat) && /^-?\d+(?:\.\d+)?$/.test(lng) && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180) {
          // q is justified only by source-owned marker evidence, never ll.
          embed.searchParams.delete('output');
          embed.searchParams.set('q', `${lat},${lng}`);
          embed.searchParams.set('output', 'embed');
        }
      } catch {
        // Invalid marker evidence cannot turn a view centre into a pin.
      }
    }
    const frame = source.createElement('iframe');
    frame.src = embed.href;
    frame.title = 'Google Maps';
    frame.className = 'data-blocks-engine-capture-google-map-embed';
    if (isGrayscale(map)) frame.classList.add('data-blocks-engine-capture-google-map-grayscale');
    frame.setAttribute('data-blocks-engine-capture-google-map-embed', '');
    frame.width = String(Math.max(1, Math.round(bounds.width)));
    frame.height = String(Math.max(1, Math.round(bounds.height)));
    frame.setAttribute(evidenceAttributes.src, frame.src);
    frame.setAttribute(evidenceAttributes.width, frame.width);
    frame.setAttribute(evidenceAttributes.height, frame.height);
    // The runtime also inserts controls beside .gm-style and dialogs beside
    // its wrapper. Clear that host boundary, retaining the ancestor chain's
    // layout styles so the embed keeps the observed responsive geometry.
    const wrapper = map.parentElement;
    const host = wrapper?.parentElement;
    const copyWrapper = copy.parentElement;
    const copyHost = copyWrapper?.parentElement;
    if (host && isHost(host) && copyWrapper && copyHost) {
      copyHost.replaceChildren(copyWrapper);
      copyWrapper.replaceChildren(copy);
    }
    copy.replaceChildren(frame);
    ported = true;
  }
  if (ported) {
    // Export strips inline iframe styles. An ordinary sheet keeps the bounded
    // surface filling its original responsive owner after that sanitization.
    const style = source.createElement('style');
    style.setAttribute('data-blocks-engine-capture-google-map-rules', '');
    style.textContent = '.data-blocks-engine-capture-google-map-embed{display:block;width:100%;height:100%;border:0}'
      + '.data-blocks-engine-capture-google-map-grayscale{filter:grayscale(1)}';
    snapshot.querySelector('head')?.appendChild(style);
  }
}
