/* SONORA production catalog data helpers.
   Published artists, releases and tracks are populated from the Cloudflare Worker manifest.
   No editorial, radio, event, chart or sample datasets are bundled here.
*/
'use strict';

var IMG = {
  ORB: 'https://image.qwenlm.ai/public_source/f63825b7-d7f9-466e-9e7c-e54c1b0e605a/1d6b83efe-923b-4c42-b1e3-faa994895aa9.png'
};

var ARTISTS = {};
var ALBUMS = [];

function artist(id) {
  if (ARTISTS[id]) return ARTISTS[id];
  return { id: id || '', name: 'Unknown artist', g: '', loc: '', ac: '#D9A441', img: IMG.ORB, sim: [], bio: '' };
}

function album(id) {
  for (var i = 0; i < ALBUMS.length; i++) {
    if (ALBUMS[i].id === id) return ALBUMS[i];
  }
  return { id: '', t: 'Unavailable release', a: '', y: 0, g: '', img: IMG.ORB, desc: '', credits: {}, tracks: [] };
}

function trackRef(ref) {
  var parts = String(ref || '').split(':');
  var release = album(parts[0]);
  var index = +parts[1] || 0;
  var track = (release.tracks && release.tracks[index]) || { id: '', t: 'Unavailable track', d: '0:00' };
  return { al: release, i: index, id: track.id || '', t: track.t, d: track.d };
}

function durS(duration) {
  var parts = String(duration || '0:00').split(':');
  return (+parts[0] || 0) * 60 + (+parts[1] || 0);
}

window.SONORA_DATA = { IMG: IMG, ARTISTS: ARTISTS, ALBUMS: ALBUMS };
window.artist = artist;
window.album = album;
window.trackRef = trackRef;
window.durS = durS;
