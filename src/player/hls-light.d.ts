// OWNER: video player agent.
// hls.js ships no typings for its "light" entry (no subtitles / alt-audio / EME), which is all the
// player needs for Jellyfin HLS. Re-export the full build's types for it.
declare module 'hls.js/light' {
  import Hls from 'hls.js';
  export default Hls;
  export * from 'hls.js';
}
