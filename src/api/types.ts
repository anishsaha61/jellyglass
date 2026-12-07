// OWNER: foundation (core). Extend additively only; do not rename existing fields.
// Typed subset of Jellyfin's OpenAPI models. Field names match the server's PascalCase JSON.

export type ItemType =
  | 'Movie'
  | 'Series'
  | 'Season'
  | 'Episode'
  | 'BoxSet'
  | 'Folder'
  | 'CollectionFolder'
  | 'UserView'
  | 'MusicAlbum'
  | 'MusicArtist'
  | 'Audio'
  | 'Playlist'
  | 'Video'
  | 'Trailer'
  | 'Person'
  | 'Genre'
  | 'MusicVideo'
  | 'TvChannel'
  | 'Program'
  | (string & {}); // allow unknown types without losing autocomplete

export type ImageType = 'Primary' | 'Backdrop' | 'Logo' | 'Thumb' | 'Banner' | 'Art' | 'Disc';

export type CollectionType =
  | 'movies'
  | 'tvshows'
  | 'music'
  | 'musicvideos'
  | 'homevideos'
  | 'boxsets'
  | 'books'
  | 'photos'
  | 'livetv'
  | 'playlists'
  | 'folders'
  | (string & {});

export interface UserItemDataDto {
  PlaybackPositionTicks?: number;
  PlayCount?: number;
  IsFavorite?: boolean;
  Played?: boolean;
  PlayedPercentage?: number;
  UnplayedItemCount?: number;
  LastPlayedDate?: string;
  Key?: string;
}

export interface NameIdPair {
  Name?: string;
  Id: string;
}

export interface BaseItemPerson {
  Id: string;
  Name: string;
  Role?: string;
  Type?: 'Actor' | 'Director' | 'Writer' | 'Producer' | 'GuestStar' | 'Composer' | (string & {});
  PrimaryImageTag?: string;
}

export type MediaStreamType = 'Video' | 'Audio' | 'Subtitle' | 'EmbeddedImage' | 'Data' | 'Lyric';

export interface MediaStream {
  Index: number;
  Type: MediaStreamType;
  Codec?: string;
  Language?: string;
  Title?: string;
  DisplayTitle?: string;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsExternal?: boolean;
  IsTextSubtitleStream?: boolean;
  SupportsExternalStream?: boolean;
  DeliveryMethod?: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop';
  DeliveryUrl?: string;
  Width?: number;
  Height?: number;
  BitRate?: number;
  Channels?: number;
  SampleRate?: number;
  VideoRange?: string;
  VideoRangeType?: string;
  AspectRatio?: string;
  Profile?: string;
}

export interface MediaSourceInfo {
  Id: string;
  Path?: string;
  Protocol?: 'File' | 'Http' | 'Rtmp' | 'Rtsp' | 'Udp' | 'Rtp' | 'Ftp' | (string & {});
  Container?: string;
  Name?: string;
  Size?: number;
  Bitrate?: number;
  RunTimeTicks?: number;
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
  TranscodingUrl?: string;
  TranscodingSubProtocol?: 'http' | 'hls' | (string & {});
  TranscodingContainer?: string;
  ETag?: string;
  MediaStreams?: MediaStream[];
  DefaultAudioStreamIndex?: number;
  DefaultSubtitleStreamIndex?: number;
  IsRemote?: boolean;
}

export interface ChapterInfo {
  StartPositionTicks: number;
  Name?: string;
  ImageTag?: string;
}

export interface BaseItemDto {
  Id: string;
  Name?: string;
  SortName?: string;
  OriginalTitle?: string;
  ServerId?: string;
  Type: ItemType;
  CollectionType?: CollectionType;
  IsFolder?: boolean;
  ParentId?: string;
  MediaType?: 'Video' | 'Audio' | 'Photo' | 'Book' | 'Unknown' | (string & {});

  Overview?: string;
  Taglines?: string[];
  /** External ids (Tmdb, Tvdb, Imdb, ...); only returned when Fields includes ProviderIds. */
  ProviderIds?: Record<string, string>;
  ProductionYear?: number;
  PremiereDate?: string;
  EndDate?: string;
  DateCreated?: string;
  Status?: string;
  RunTimeTicks?: number;
  CommunityRating?: number;
  CriticRating?: number;
  OfficialRating?: string;
  Genres?: string[];
  GenreItems?: NameIdPair[];
  Studios?: NameIdPair[];
  Tags?: string[];
  People?: BaseItemPerson[];
  ChildCount?: number;
  RecursiveItemCount?: number;
  Container?: string;

  UserData?: UserItemDataDto;

  // Images
  ImageTags?: Partial<Record<ImageType, string>>;
  BackdropImageTags?: string[];
  ImageBlurHashes?: Partial<Record<ImageType, Record<string, string>>>;
  PrimaryImageAspectRatio?: number;
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
  ParentThumbItemId?: string;
  ParentThumbImageTag?: string;
  ParentPrimaryImageItemId?: string;
  ParentPrimaryImageTag?: string;
  SeriesPrimaryImageTag?: string;
  AlbumPrimaryImageTag?: string;
  AlbumId?: string;

  // TV
  SeriesId?: string;
  SeriesName?: string;
  SeasonId?: string;
  SeasonName?: string;
  IndexNumber?: number;
  IndexNumberEnd?: number;
  ParentIndexNumber?: number;

  // Music
  Album?: string;
  AlbumArtist?: string;
  AlbumArtists?: NameIdPair[];
  Artists?: string[];
  ArtistItems?: NameIdPair[];

  // Playback
  MediaSources?: MediaSourceInfo[];
  MediaStreams?: MediaStream[];
  Chapters?: ChapterInfo[];
  LocationType?: string;
}

export interface QueryResult<T> {
  Items: T[];
  TotalRecordCount: number;
  StartIndex?: number;
}

export interface PublicSystemInfo {
  LocalAddress?: string;
  ServerName?: string;
  Version?: string;
  ProductName?: string;
  OperatingSystem?: string;
  Id?: string;
  StartupWizardCompleted?: boolean;
}

export interface UserDto {
  Id: string;
  Name: string;
  ServerId?: string;
  PrimaryImageTag?: string;
  HasPassword?: boolean;
  Policy?: { IsAdministrator?: boolean; EnableMediaPlayback?: boolean; EnableContentDownloading?: boolean };
  Configuration?: Record<string, unknown>;
}

export interface AuthenticationResult {
  User: UserDto;
  AccessToken: string;
  ServerId: string;
  SessionInfo?: Record<string, unknown>;
}

export interface PlaybackInfoResponse {
  MediaSources: MediaSourceInfo[];
  PlaySessionId?: string;
  ErrorCode?: 'NotAllowed' | 'NoCompatibleStream' | 'RateLimitExceeded' | (string & {});
}

/** Minimal DeviceProfile shape. The video-player agent owns building real profiles. */
export interface DeviceProfile {
  Name?: string;
  MaxStreamingBitrate?: number;
  MaxStaticBitrate?: number;
  MusicStreamingTranscodingBitrate?: number;
  DirectPlayProfiles?: Array<{ Container?: string; Type: 'Video' | 'Audio' | 'Photo'; VideoCodec?: string; AudioCodec?: string }>;
  TranscodingProfiles?: Array<{
    Container: string;
    Type: 'Video' | 'Audio' | 'Photo';
    VideoCodec?: string;
    AudioCodec?: string;
    Protocol?: 'http' | 'hls';
    Context?: 'Streaming' | 'Static';
    MaxAudioChannels?: string;
    MinSegments?: number;
    BreakOnNonKeyFrames?: boolean;
    CopyTimestamps?: boolean;
  }>;
  ContainerProfiles?: unknown[];
  CodecProfiles?: unknown[];
  SubtitleProfiles?: Array<{ Format: string; Method: 'Encode' | 'Embed' | 'External' | 'Hls' | 'Drop' }>;
  [key: string]: unknown;
}

export interface PlaybackProgressInfo {
  ItemId: string;
  MediaSourceId?: string;
  PlaySessionId?: string;
  PositionTicks?: number;
  IsPaused?: boolean;
  IsMuted?: boolean;
  VolumeLevel?: number;
  AudioStreamIndex?: number;
  SubtitleStreamIndex?: number;
  PlayMethod?: 'DirectPlay' | 'DirectStream' | 'Transcode';
  CanSeek?: boolean;
  EventName?: string;
  PlaybackRate?: number;
}

export interface PlaybackStopInfo {
  ItemId: string;
  MediaSourceId?: string;
  PlaySessionId?: string;
  PositionTicks?: number;
  Failed?: boolean;
}

export type SortOrder = 'Ascending' | 'Descending';

export type ItemSortBy =
  | 'SortName'
  | 'Name'
  | 'PremiereDate'
  | 'ProductionYear'
  | 'DateCreated'
  | 'DatePlayed'
  | 'CommunityRating'
  | 'CriticRating'
  | 'Runtime'
  | 'Random'
  | 'PlayCount'
  | 'IndexNumber'
  | 'ParentIndexNumber'
  | 'Album'
  | 'AlbumArtist'
  | 'Artist'
  | (string & {});

export type ItemFields =
  | 'Overview'
  | 'Genres'
  | 'People'
  | 'MediaSources'
  | 'MediaStreams'
  | 'Chapters'
  | 'PrimaryImageAspectRatio'
  | 'ParentId'
  | 'Studios'
  | 'Taglines'
  | 'DateCreated'
  | 'ChildCount'
  | 'RecursiveItemCount'
  | 'Path'
  | 'Tags'
  | 'OriginalTitle'
  | 'ProviderIds'
  | (string & {});

export interface GetItemsParams {
  parentId?: string;
  includeItemTypes?: ItemType[];
  excludeItemTypes?: ItemType[];
  sortBy?: ItemSortBy[];
  sortOrder?: SortOrder;
  startIndex?: number;
  limit?: number;
  searchTerm?: string;
  fields?: ItemFields[];
  recursive?: boolean;
  filters?: Array<'IsPlayed' | 'IsUnplayed' | 'IsFavorite' | 'IsResumable' | 'IsFolder' | 'IsNotFolder'>;
  genres?: string[];
  years?: number[];
  personIds?: string[];
  artistIds?: string[];
  albumArtistIds?: string[];
  albumIds?: string[];
  ids?: string[];
  isFavorite?: boolean;
  enableImageTypes?: ImageType[];
  imageTypeLimit?: number;
  enableUserData?: boolean;
  mediaTypes?: string[];
}
