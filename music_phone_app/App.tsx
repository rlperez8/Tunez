import Slider from '@react-native-community/slider';
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import { startTransition, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  UIManager,
  View,
} from 'react-native';

type Track = {
  id: string;
  title: string;
  source_url: string;
  audio_format: string;
  output_dir: string;
  saved_files: string[];
  duration_seconds?: number | null;
  added_at_unix: number;
};

type Playlist = {
  id: string;
  name: string;
  track_ids: string[];
  created_at_unix: number;
};

type LibraryResponse = {
  tracks: Track[];
  playlists: Playlist[];
};

type DownloadResponse = {
  track: Track;
};

type PlaylistResponse = {
  playlist: Playlist;
};

type BottomSheet = 'import' | 'playlists' | null;
type PlaybackMode = 'original' | 'screwed' | 'bass_boost';

const ALL_PLAYLISTS_ID = 'all';
const TEST_BACKEND_URL = 'http://192.168.1.189:3000';
const SCREWED_SPEED_FACTOR = 0.79;

export default function App() {
  const player = useAudioPlayer(null, { updateInterval: 250 });
  const playbackStatus = useAudioPlayerStatus(player);
  const playbackRequestIdRef = useRef(0);

  const [apiUrl] = useState(TEST_BACKEND_URL);
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState(ALL_PLAYLISTS_ID);
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null);
  const [activePlaybackMode, setActivePlaybackMode] = useState<PlaybackMode | null>(null);
  const [activeSheet, setActiveSheet] = useState<BottomSheet>(null);
  const [selectedPlaybackMode, setSelectedPlaybackMode] = useState<PlaybackMode>('original');
  const [isHydrating, setIsHydrating] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCreatingPlaylist, setIsCreatingPlaylist] = useState(false);
  const [isDeletingPlaylist, setIsDeletingPlaylist] = useState(false);
  const [membershipBusyKey, setMembershipBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [noticeMessage, setNoticeMessage] = useState('');
  const [isCreatingPlaylistInline, setIsCreatingPlaylistInline] = useState(false);
  const [isSeeking, setIsSeeking] = useState(false);
  const [seekPreviewTime, setSeekPreviewTime] = useState<number | null>(null);

  const isImportSheetOpen = activeSheet === 'import';
  const isPlaylistSheetOpen = activeSheet === 'playlists';
  const selectedPlaylist =
    selectedPlaylistId === ALL_PLAYLISTS_ID
      ? null
      : playlists.find((playlist) => playlist.id === selectedPlaylistId) ?? null;
  const visibleTracks = selectedPlaylist
    ? tracks.filter((track) => selectedPlaylist.track_ids.includes(track.id))
    : tracks;
  const activeTrack = tracks.find((track) => track.id === activeTrackId) ?? null;
  const queueTracks =
    activeTrackId && visibleTracks.some((track) => track.id === activeTrackId)
      ? visibleTracks
      : tracks;
  const queueIndex = activeTrackId
    ? queueTracks.findIndex((track) => track.id === activeTrackId)
    : -1;
  const hasPreviousTrack = queueIndex > 0;
  const hasNextTrack = queueIndex >= 0 && queueIndex < queueTracks.length - 1;
  const activeTrackBaseDuration =
    activeTrack?.duration_seconds && activeTrack.duration_seconds > 0
      ? activeTrack.duration_seconds
      : playbackStatus.duration;
  const resolvedDuration =
    activeTrackBaseDuration > 0
      ? estimateDurationForMode(activeTrackBaseDuration, activePlaybackMode ?? 'original')
      : playbackStatus.duration;
  const displayedCurrentTime =
    isSeeking && seekPreviewTime !== null ? seekPreviewTime : playbackStatus.currentTime;
  const seekDuration =
    Number.isFinite(resolvedDuration) && resolvedDuration > 0
      ? resolvedDuration
      : 1;
  const bottomInsetHeight =
    92 +
    (activeTrack ? 220 : 0) +
    (isImportSheetOpen ? 220 : 0) +
    (isPlaylistSheetOpen ? 268 : 0);

  useEffect(() => {
    if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
      UIManager.setLayoutAnimationEnabledExperimental(true);
    }
    void configureAudio();
    void fetchLibrary(TEST_BACKEND_URL, false).finally(() => setIsHydrating(false));
  }, []);

  useEffect(() => {
    if (playbackStatus.didJustFinish) {
      if (hasNextTrack) {
        void playTrack(queueTracks[queueIndex + 1], activePlaybackMode ?? undefined);
      } else {
        setActiveTrackId(null);
        setActivePlaybackMode(null);
      }
    }
  }, [activePlaybackMode, hasNextTrack, playbackStatus.didJustFinish, queueIndex, queueTracks]);

  async function configureAudio() {
    await setAudioModeAsync({
      allowsRecording: false,
      interruptionMode: 'doNotMix',
      playsInSilentMode: true,
      shouldPlayInBackground: false,
      shouldRouteThroughEarpiece: false,
    });
  }

  async function fetchLibrary(urlOverride?: string, showSpinner = true) {
    const baseUrl = normalizeApiUrl(urlOverride ?? apiUrl);
    if (!baseUrl) {
      return;
    }
    if (showSpinner) {
      setIsRefreshing(true);
    }
    try {
      const response = await fetch(`${baseUrl}/library`);
      const payload = (await response.json()) as LibraryResponse | { error?: string };
      if (!response.ok) {
        throw new Error(getApiError(payload) || 'Could not load your library.');
      }
      const library = payload as LibraryResponse;
      startTransition(() => {
        setTracks(library.tracks ?? []);
        setPlaylists(sortPlaylists(library.playlists ?? []));
      });
      if (
        selectedPlaylistId !== ALL_PLAYLISTS_ID &&
        !(library.playlists ?? []).some((playlist) => playlist.id === selectedPlaylistId)
      ) {
        setSelectedPlaylistId(ALL_PLAYLISTS_ID);
      }
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not load your library.'));
    } finally {
      setIsRefreshing(false);
    }
  }

  async function submitTrack() {
    if (!youtubeUrl.trim()) {
      setErrorMessage('Paste a YouTube URL first.');
      return;
    }
    setIsSubmitting(true);
    try {
      const response = await fetch(`${apiUrl}/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: youtubeUrl.trim(), audio_format: 'mp3' }),
      });
      const payload = (await response.json()) as DownloadResponse | { error?: string };
      if (!response.ok) {
        throw new Error(getApiError(payload) || 'Could not add that track.');
      }
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setYoutubeUrl('');
      setActiveSheet(null);
      setTracks((currentTracks) => [(payload as DownloadResponse).track, ...currentTracks]);
      setNoticeMessage(`Added "${(payload as DownloadResponse).track.title}".`);
      setErrorMessage('');
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not add that track.'));
    } finally {
      setIsSubmitting(false);
    }
  }

  async function createPlaylist() {
    if (!newPlaylistName.trim()) {
      setErrorMessage('Enter a playlist name first.');
      return;
    }
    setIsCreatingPlaylist(true);
    try {
      const response = await fetch(`${apiUrl}/playlists`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newPlaylistName.trim() }),
      });
      const payload = (await response.json()) as PlaylistResponse | { error?: string };
      if (!response.ok) {
        throw new Error(getApiError(payload) || 'Could not create that playlist.');
      }
      const playlist = (payload as PlaylistResponse).playlist;
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setNewPlaylistName('');
      setIsCreatingPlaylistInline(false);
      setSelectedPlaylistId(playlist.id);
      setPlaylists((current) => sortPlaylists([...current, playlist]));
      setNoticeMessage(`Created "${playlist.name}".`);
      setErrorMessage('');
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not create that playlist.'));
    } finally {
      setIsCreatingPlaylist(false);
    }
  }

  async function deleteSelectedPlaylist() {
    if (!selectedPlaylist) {
      return;
    }
    setIsDeletingPlaylist(true);
    try {
      const response = await fetch(`${apiUrl}/playlists/${selectedPlaylist.id}`, {
        method: 'DELETE',
      });
      if (!response.ok && response.status !== 204) {
        const payload = (await response.json()) as { error?: string };
        throw new Error(payload.error || 'Could not delete that playlist.');
      }
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setPlaylists((current) => current.filter((playlist) => playlist.id !== selectedPlaylist.id));
      setSelectedPlaylistId(ALL_PLAYLISTS_ID);
      setNoticeMessage(`Deleted "${selectedPlaylist.name}".`);
      setErrorMessage('');
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not delete that playlist.'));
    } finally {
      setIsDeletingPlaylist(false);
    }
  }

  async function toggleTrackInPlaylist(trackId: string, playlist: Playlist) {
    const membershipKey = `${playlist.id}:${trackId}`;
    const isMember = playlist.track_ids.includes(trackId);
    setMembershipBusyKey(membershipKey);
    try {
      const response = await fetch(
        isMember
          ? `${apiUrl}/playlists/${playlist.id}/tracks/${trackId}`
          : `${apiUrl}/playlists/${playlist.id}/tracks`,
        {
          method: isMember ? 'DELETE' : 'POST',
          headers: isMember ? undefined : { 'Content-Type': 'application/json' },
          body: isMember ? undefined : JSON.stringify({ track_id: trackId }),
        }
      );
      const payload = (await response.json()) as PlaylistResponse | { error?: string };
      if (!response.ok) {
        throw new Error(getApiError(payload) || 'Could not update that playlist.');
      }
      const updated = (payload as PlaylistResponse).playlist;
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setPlaylists((current) =>
        sortPlaylists(current.map((entry) => (entry.id === updated.id ? updated : entry)))
      );
      setErrorMessage('');
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not update that playlist.'));
    } finally {
      setMembershipBusyKey(null);
    }
  }

  function toggleBottomSheet(nextSheet: Exclude<BottomSheet, null>) {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setActiveSheet((current) => (current === nextSheet ? null : nextSheet));
    if (nextSheet !== 'playlists') {
      setIsCreatingPlaylistInline(false);
    }
  }

  async function playTrack(
    track: Track,
    modeOverride?: PlaybackMode,
    startAtSeconds?: number,
    autoplay = true
  ) {
    const mode = modeOverride ?? selectedPlaybackMode;
    const streamUrl = `${apiUrl}/tracks/${track.id}/stream?mode=${mode}`;
    const previousCurrentTime = player.currentTime;
    setErrorMessage('');

    if (activeTrackId === track.id && activePlaybackMode === mode) {
      if (playbackStatus.playing) {
        player.pause();
      } else {
        player.play();
      }
      return;
    }

    setActiveTrackId(track.id);
    setActivePlaybackMode(mode);
    setIsSeeking(false);
    setSeekPreviewTime(null);
    const requestId = ++playbackRequestIdRef.current;
    player.replace({ uri: streamUrl });

    const isLoaded = await waitForPlayerToLoad(player, playbackRequestIdRef, requestId);
    if (requestId !== playbackRequestIdRef.current) {
      return;
    }

    if (!isLoaded) {
      setErrorMessage('The selected audio version took too long to load.');
      return;
    }

    if (typeof startAtSeconds === 'number' && Number.isFinite(startAtSeconds) && startAtSeconds > 0) {
      await waitForPlayerToResetForNewSource(
        player,
        playbackRequestIdRef,
        requestId,
        previousCurrentTime
      );

      if (requestId !== playbackRequestIdRef.current) {
        return;
      }

      try {
        const seekApplied = await seekPlayerToTimeWithRetries(
          player,
          startAtSeconds,
          playbackRequestIdRef,
          requestId
        );

        if (!seekApplied) {
          setErrorMessage('Could not keep your place while switching audio modes.');
        }
      } catch {
        setErrorMessage('Could not keep your place while switching audio modes.');
      }
    }

    if (requestId !== playbackRequestIdRef.current) {
      return;
    }

    if (autoplay) {
      player.play();
    } else {
      player.pause();
    }
  }

  async function toggleTrackPlayback(track: Track) {
    await playTrack(track);
  }

  async function setPlaybackMode(nextMode: PlaybackMode) {
    setSelectedPlaybackMode(nextMode);
    if (!activeTrack) {
      return;
    }
    const currentMode = activePlaybackMode ?? 'original';
    const currentDuration = estimateDurationForMode(activeTrackBaseDuration, currentMode);
    const nextDuration = estimateDurationForMode(activeTrackBaseDuration, nextMode);
    const resumeAt =
      currentDuration > 0 && nextDuration > 0
        ? clampNumber((playbackStatus.currentTime / currentDuration) * nextDuration, 0, nextDuration)
        : playbackStatus.currentTime;
    const shouldKeepPlaying = playbackStatus.playing;
    await playTrack(activeTrack, nextMode, resumeAt, shouldKeepPlaying);
  }

  async function playPreviousTrack() {
    if (!hasPreviousTrack) {
      return;
    }
    await playTrack(queueTracks[queueIndex - 1], activePlaybackMode ?? undefined);
  }

  async function playNextTrack() {
    if (!hasNextTrack) {
      return;
    }
    await playTrack(queueTracks[queueIndex + 1], activePlaybackMode ?? undefined);
  }

  async function commitSeek(nextTime: number) {
    setIsSeeking(false);
    setSeekPreviewTime(null);

    if (!Number.isFinite(nextTime) || resolvedDuration <= 0) {
      return;
    }

    try {
      await player.seekTo(clampNumber(nextTime, 0, resolvedDuration));
      setErrorMessage('');
    } catch (error) {
      setErrorMessage(getErrorMessage(error, 'Could not seek through this track.'));
    }
  }

  function renderTrack({ item }: { item: Track }) {
    const isActiveTrack = activeTrackId === item.id;
    const isPlayingTrack = isActiveTrack && playbackStatus.playing;
    const trackModeLabel = describeMode(activeTrackId === item.id ? activePlaybackMode : null);
    const playlistCount = playlists.filter((playlist) => playlist.track_ids.includes(item.id)).length;

    return (
      <View style={[styles.trackCard, isActiveTrack && styles.trackCardActive]}>
        <View style={styles.trackRow}>
          <View style={styles.trackTextWrap}>
            <Text style={styles.trackTitle}>{item.title}</Text>
            <Text style={styles.trackMeta}>
              {playlistCount} playlists | {formatTimestamp(item.added_at_unix)}
            </Text>
          </View>
          <Pressable onPress={() => void toggleTrackPlayback(item)}>
            <LinearGradient
              colors={isActiveTrack ? ['#ef4444', '#f97316'] : ['#0f172a', '#1d3557']}
              style={styles.playButton}
            >
              <Text style={styles.playButtonText}>{isPlayingTrack ? 'Pause' : 'Play'}</Text>
            </LinearGradient>
          </Pressable>
        </View>

        <Text style={styles.trackStatus}>
          {isActiveTrack
            ? `${trackModeLabel} ${formatClock(playbackStatus.currentTime)} / ${formatClock(
                estimateDurationForMode(
                  item.duration_seconds ?? playbackStatus.duration,
                  activePlaybackMode ?? 'original'
                )
              )}`
            : 'Ready to play'}
        </Text>
        <Text style={styles.trackUrl} numberOfLines={1}>
          {item.source_url}
        </Text>

        <View style={styles.membershipWrap}>
          {playlists.length === 0 ? (
            <Text style={styles.membershipHint}>Create playlists from the bottom bar to organize tracks.</Text>
          ) : (
            playlists.map((playlist) => {
              const membershipKey = `${playlist.id}:${item.id}`;
              const isMember = playlist.track_ids.includes(item.id);
              return (
                <Pressable
                  key={membershipKey}
                  disabled={membershipBusyKey === membershipKey}
                  onPress={() => void toggleTrackInPlaylist(item.id, playlist)}
                  style={[styles.membershipChip, isMember && styles.membershipChipActive]}
                >
                  <Text style={[styles.membershipText, isMember && styles.membershipTextActive]}>
                    {isMember ? 'In' : 'Add'} {playlist.name}
                  </Text>
                </Pressable>
              );
            })
          )}
        </View>
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.safeArea}
      >
        <LinearGradient colors={['#071422', '#10253a', '#19324b']} style={styles.screen}>
          <FlatList
            data={visibleTracks}
            keyExtractor={(item) => item.id}
            renderItem={renderTrack}
            contentContainerStyle={[styles.content, { paddingBottom: 24 }]}
            refreshControl={
              <RefreshControl
                refreshing={isRefreshing}
                onRefresh={() => void fetchLibrary()}
                tintColor="#fff"
              />
            }
            ListHeaderComponent={
              <>
                {errorMessage ? (
                  <View style={styles.bannerError}>
                    <Text style={styles.bannerErrorText}>{errorMessage}</Text>
                  </View>
                ) : null}
                {noticeMessage ? (
                  <View style={styles.bannerNotice}>
                    <Text style={styles.bannerNoticeText}>{noticeMessage}</Text>
                  </View>
                ) : null}

                <View style={styles.sectionRow}>
                  <View>
                    <Text style={styles.sectionTitle}>
                      {selectedPlaylist ? selectedPlaylist.name : 'All Tracks'}
                    </Text>
                    <Text style={styles.sectionBody}>
                      {selectedPlaylist
                        ? 'Showing tracks in this playlist.'
                        : 'Every saved track in your library.'}
                    </Text>
                  </View>
                  <Text style={styles.sectionCount}>{visibleTracks.length} tracks</Text>
                </View>

                {isHydrating ? (
                  <View style={styles.loadingRow}>
                    <ActivityIndicator color="#fff" />
                    <Text style={styles.loadingText}>Loading your library...</Text>
                  </View>
                ) : null}
              </>
            }
            ListEmptyComponent={
              isHydrating ? null : (
                <View style={styles.emptyCard}>
                  <Text style={styles.emptyTitle}>Nothing here yet</Text>
                  <Text style={styles.emptyBody}>
                    {selectedPlaylist
                      ? 'Open playlists from the bottom bar to switch or organize tracks.'
                      : 'Use the Import button in the bottom bar to add your first track.'}
                  </Text>
                </View>
              )
            }
            ListFooterComponent={<View style={{ height: bottomInsetHeight }} />}
          />

          <View style={styles.bottomOverlay}>
            {isImportSheetOpen ? (
              <View style={styles.bottomSheetCard}>
                <View style={styles.sheetHeader}>
                  <Text style={styles.sheetTitle}>Import Track</Text>
                  <Pressable
                    style={styles.sheetCloseButton}
                    onPress={() => toggleBottomSheet('import')}
                  >
                    <Text style={styles.sheetCloseText}>x</Text>
                  </Pressable>
                </View>
                <TextInput
                  style={[styles.sheetInput, styles.multiline]}
                  value={youtubeUrl}
                  onChangeText={setYoutubeUrl}
                  placeholder="Paste a YouTube link"
                  placeholderTextColor="#6b7280"
                  autoCapitalize="none"
                  autoCorrect={false}
                  multiline
                />
                <Pressable
                  style={[styles.sheetPrimaryButton, isSubmitting && styles.buttonDisabled]}
                  onPress={() => void submitTrack()}
                  disabled={isSubmitting}
                >
                  <Text style={styles.sheetPrimaryButtonText}>
                    {isSubmitting ? 'Adding...' : 'Add to library'}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {isPlaylistSheetOpen ? (
              <View style={styles.bottomSheetCard}>
                <View style={styles.sheetHeader}>
                  <Text style={styles.sheetTitle}>Playlists</Text>
                  <Pressable
                    style={styles.sheetCloseButton}
                    onPress={() => toggleBottomSheet('playlists')}
                  >
                    <Text style={styles.sheetCloseText}>x</Text>
                  </Pressable>
                </View>
                {isCreatingPlaylistInline ? (
                  <View style={styles.sheetCreateWrap}>
                    <TextInput
                      style={styles.sheetInput}
                      value={newPlaylistName}
                      onChangeText={setNewPlaylistName}
                      placeholder="New playlist name"
                      placeholderTextColor="#6b7280"
                      autoCapitalize="words"
                    />
                    <View style={styles.row}>
                      <Pressable
                        style={[
                          styles.sheetPrimaryButton,
                          styles.flex,
                          isCreatingPlaylist && styles.buttonDisabled,
                        ]}
                        onPress={() => void createPlaylist()}
                        disabled={isCreatingPlaylist}
                      >
                        <Text style={styles.sheetPrimaryButtonText}>
                          {isCreatingPlaylist ? 'Creating...' : 'Create playlist'}
                        </Text>
                      </Pressable>
                      <Pressable
                        style={styles.sheetSecondaryButton}
                        onPress={() => setIsCreatingPlaylistInline(false)}
                      >
                        <Text style={styles.sheetSecondaryButtonText}>Back</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <>
                    <Pressable
                      style={styles.sheetSecondaryButton}
                      onPress={() => setIsCreatingPlaylistInline(true)}
                    >
                      <Text style={styles.sheetSecondaryButtonText}>New Playlist</Text>
                    </Pressable>
                    <ScrollView style={styles.playlistList} showsVerticalScrollIndicator={false}>
                      <View style={styles.playlistListInner}>
                        <Pressable
                          style={[
                            styles.playlistListItem,
                            selectedPlaylistId === ALL_PLAYLISTS_ID && styles.playlistListItemActive,
                          ]}
                          onPress={() => setSelectedPlaylistId(ALL_PLAYLISTS_ID)}
                        >
                          <View>
                            <Text
                              style={[
                                styles.playlistListTitle,
                                selectedPlaylistId === ALL_PLAYLISTS_ID && styles.playlistListTitleActive,
                              ]}
                            >
                              All Tracks
                            </Text>
                            <Text
                              style={[
                                styles.playlistListMeta,
                                selectedPlaylistId === ALL_PLAYLISTS_ID && styles.playlistListMetaActive,
                              ]}
                            >
                              {tracks.length} tracks
                            </Text>
                          </View>
                          <Text
                            style={[
                              styles.playlistListChevron,
                              selectedPlaylistId === ALL_PLAYLISTS_ID && styles.playlistListChevronActive,
                            ]}
                          >
                            {'>'}
                          </Text>
                        </Pressable>
                        {playlists.map((playlist) => (
                          <Pressable
                            key={playlist.id}
                            style={[
                              styles.playlistListItem,
                              selectedPlaylistId === playlist.id && styles.playlistListItemActive,
                            ]}
                            onPress={() => setSelectedPlaylistId(playlist.id)}
                          >
                            <View>
                              <Text
                                style={[
                                  styles.playlistListTitle,
                                  selectedPlaylistId === playlist.id && styles.playlistListTitleActive,
                                ]}
                              >
                                {playlist.name}
                              </Text>
                              <Text
                                style={[
                                  styles.playlistListMeta,
                                  selectedPlaylistId === playlist.id && styles.playlistListMetaActive,
                                ]}
                              >
                                {playlist.track_ids.length} tracks
                              </Text>
                            </View>
                            <Text
                              style={[
                                styles.playlistListChevron,
                                selectedPlaylistId === playlist.id && styles.playlistListChevronActive,
                              ]}
                            >
                              {'>'}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </ScrollView>
                  </>
                )}
                {selectedPlaylist ? (
                  <Pressable
                    style={[styles.deleteButton, isDeletingPlaylist && styles.buttonDisabled]}
                    onPress={() => void deleteSelectedPlaylist()}
                    disabled={isDeletingPlaylist}
                  >
                    <Text style={styles.deleteButtonText}>
                      {isDeletingPlaylist ? 'Deleting...' : `Delete ${selectedPlaylist.name}`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {activeTrack ? (
              <LinearGradient
                colors={['rgba(10,18,34,0.96)', 'rgba(22,44,71,0.98)']}
                style={styles.nowPlayingDock}
              >
                <View style={styles.nowPlayingTextWrap}>
                  <Text style={styles.nowPlayingEyebrow}>Now Playing</Text>
                  <Text numberOfLines={1} style={styles.nowPlayingTitle}>
                    {activeTrack.title}
                  </Text>
                  <Text numberOfLines={1} style={styles.nowPlayingBody}>
                    {describePlayback(activePlaybackMode)}
                  </Text>
                </View>
                <View style={styles.seekWrap}>
                  <Slider
                    style={styles.seekSlider}
                    minimumValue={0}
                    maximumValue={seekDuration}
                    value={clampNumber(displayedCurrentTime, 0, seekDuration)}
                    disabled={resolvedDuration <= 0}
                    minimumTrackTintColor="#fb923c"
                    maximumTrackTintColor="rgba(255,255,255,0.18)"
                    thumbTintColor="#fff7ed"
                    tapToSeek
                    onSlidingStart={(value) => {
                      setIsSeeking(true);
                      setSeekPreviewTime(value);
                    }}
                    onValueChange={(value) => {
                      setSeekPreviewTime(value);
                    }}
                    onSlidingComplete={(value) => {
                      void commitSeek(value);
                    }}
                  />
                  <View style={styles.seekTimeRow}>
                    <Text style={styles.seekTimeText}>{formatClock(displayedCurrentTime)}</Text>
                    <Text style={styles.seekTimeText}>{formatClock(resolvedDuration)}</Text>
                  </View>
                </View>
                <View style={styles.playerModeRow}>
                  <Pressable
                    style={[styles.playerModeChip, selectedPlaybackMode === 'original' && styles.playerModeChipActive]}
                    onPress={() => void setPlaybackMode('original')}
                  >
                    <Text
                      style={[
                        styles.playerModeText,
                        selectedPlaybackMode === 'original' && styles.playerModeTextActive,
                      ]}
                    >
                      Original
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.playerModeChip, selectedPlaybackMode === 'screwed' && styles.playerModeChipActive]}
                    onPress={() => void setPlaybackMode('screwed')}
                  >
                    <Text
                      style={[
                        styles.playerModeText,
                        selectedPlaybackMode === 'screwed' && styles.playerModeTextActive,
                      ]}
                    >
                      Screwed
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.playerModeChip, selectedPlaybackMode === 'bass_boost' && styles.playerModeChipActive]}
                    onPress={() => void setPlaybackMode('bass_boost')}
                  >
                    <Text
                      style={[
                        styles.playerModeText,
                        selectedPlaybackMode === 'bass_boost' && styles.playerModeTextActive,
                      ]}
                    >
                      Bass
                    </Text>
                  </Pressable>
                </View>
                <View style={styles.transportRow}>
                  <Pressable
                    disabled={!hasPreviousTrack}
                    onPress={() => void playPreviousTrack()}
                    style={[styles.transportButton, !hasPreviousTrack && styles.transportButtonDisabled]}
                  >
                    <Text style={styles.transportButtonText}>Prev</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => void toggleTrackPlayback(activeTrack)}
                    style={[styles.transportButton, styles.transportButtonPrimary]}
                  >
                    <Text
                      style={[
                        styles.transportButtonText,
                        styles.transportButtonPrimaryText,
                      ]}
                    >
                      {playbackStatus.playing ? 'Pause' : 'Play'}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={!hasNextTrack}
                    onPress={() => void playNextTrack()}
                    style={[styles.transportButton, !hasNextTrack && styles.transportButtonDisabled]}
                  >
                    <Text style={styles.transportButtonText}>Next</Text>
                  </Pressable>
                </View>
              </LinearGradient>
            ) : null}

            <View style={styles.bottomMenuBar}>
              <Pressable
                style={[styles.menuAction, isImportSheetOpen && styles.menuActionActive]}
                onPress={() => toggleBottomSheet('import')}
              >
                <Text
                  style={[styles.menuActionIcon, isImportSheetOpen && styles.menuActionIconActive]}
                >
                  +
                </Text>
                <Text
                  style={[
                    styles.menuActionLabel,
                    isImportSheetOpen && styles.menuActionLabelActive,
                  ]}
                >
                  Import
                </Text>
              </Pressable>
              <Pressable
                style={[styles.menuAction, isPlaylistSheetOpen && styles.menuActionActive]}
                onPress={() => toggleBottomSheet('playlists')}
              >
                <Text
                  style={[
                    styles.menuActionIcon,
                    isPlaylistSheetOpen && styles.menuActionIconActive,
                  ]}
                >
                  =
                </Text>
                <Text
                  style={[
                    styles.menuActionLabel,
                    isPlaylistSheetOpen && styles.menuActionLabelActive,
                  ]}
                >
                  Playlists
                </Text>
              </Pressable>
            </View>
          </View>
        </LinearGradient>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function normalizeApiUrl(value: string) {
  return value.trim().replace(/\/+$/, '');
}

function formatTimestamp(unixSeconds: number) {
  return new Date(unixSeconds * 1000).toLocaleDateString();
}

function formatClock(totalSeconds: number) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '0:00';
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function getApiError(payload: unknown) {
  return typeof payload === 'object' &&
    payload !== null &&
    'error' in payload &&
    typeof payload.error === 'string'
    ? payload.error
    : '';
}

function sortPlaylists(playlists: Playlist[]) {
  return [...playlists].sort((left, right) => left.name.localeCompare(right.name));
}

function describeMode(mode: PlaybackMode | null) {
  switch (mode) {
    case 'screwed':
      return 'Screwed';
    case 'bass_boost':
      return 'Bass Boost';
    default:
      return 'Original';
  }
}

function describePlayback(mode: PlaybackMode | null) {
  return `${describeMode(mode)} mix`;
}

function clampNumber(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function estimateDurationForMode(durationSeconds: number, mode: PlaybackMode) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return 0;
  }

  switch (mode) {
    case 'screwed':
      return durationSeconds / SCREWED_SPEED_FACTOR;
    case 'bass_boost':
    case 'original':
    default:
      return durationSeconds;
  }
}

async function waitForPlayerToLoad(
  player: ReturnType<typeof useAudioPlayer>,
  playbackRequestIdRef: React.RefObject<number>,
  requestId: number,
  timeoutMs = 4000
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (playbackRequestIdRef.current !== requestId) {
      return false;
    }

    if (player.isLoaded) {
      return true;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return playbackRequestIdRef.current === requestId && player.isLoaded;
}

async function waitForPlayerToResetForNewSource(
  player: ReturnType<typeof useAudioPlayer>,
  playbackRequestIdRef: React.RefObject<number>,
  requestId: number,
  previousCurrentTime: number,
  timeoutMs = 1500
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (playbackRequestIdRef.current !== requestId) {
      return false;
    }

    if (player.isLoaded && player.currentTime <= 0.25) {
      return true;
    }

    if (
      player.isLoaded &&
      Number.isFinite(previousCurrentTime) &&
      previousCurrentTime > 0.5 &&
      player.currentTime < previousCurrentTime - 0.5
    ) {
      return true;
    }

    await delay(50);
  }

  return playbackRequestIdRef.current === requestId;
}

async function seekPlayerToTimeWithRetries(
  player: ReturnType<typeof useAudioPlayer>,
  targetTime: number,
  playbackRequestIdRef: React.RefObject<number>,
  requestId: number,
  maxAttempts = 8
) {
  const clampedTarget = Math.max(0, targetTime);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (playbackRequestIdRef.current !== requestId) {
      return false;
    }

    try {
      await player.seekTo(clampedTarget);
    } catch {
      // Keep retrying while the new stream settles.
    }

    await delay(attempt < 2 ? 120 : 180);

    if (playbackRequestIdRef.current !== requestId) {
      return false;
    }

    if (Math.abs(player.currentTime - clampedTarget) <= 1.25) {
      return true;
    }
  }

  return false;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#071422' },
  screen: { flex: 1 },
  content: { padding: 18, gap: 14, paddingBottom: 260 },
  row: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  flex: { flex: 1 },
  smallButton: { minWidth: 88 },
  buttonDisabled: { opacity: 0.55 },

  bannerError: { backgroundColor: '#fff1f2', borderRadius: 18, padding: 14 },
  bannerErrorText: { color: '#be123c' },
  bannerNotice: { backgroundColor: '#ecfdf5', borderRadius: 18, padding: 14 },
  bannerNoticeText: { color: '#065f46' },

  sectionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    marginTop: 6,
  },
  sectionTitle: { color: '#f8fafc', fontSize: 22, fontWeight: '800' },
  sectionBody: { color: '#cbd5e1', fontSize: 13, marginTop: 4 },
  sectionCount: { color: '#fde68a', fontWeight: '800' },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  loadingText: { color: '#f8fafc' },

  emptyCard: { backgroundColor: 'rgba(255,255,255,0.95)', borderRadius: 24, padding: 24 },
  emptyTitle: { color: '#111827', fontSize: 20, fontWeight: '800', marginBottom: 8 },
  emptyBody: { color: '#4b5563', lineHeight: 22 },

  trackCard: { backgroundColor: 'rgba(255,255,255,0.97)', borderRadius: 24, padding: 18, gap: 12 },
  trackCardActive: { borderWidth: 2, borderColor: '#f97316' },
  trackRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  trackTextWrap: { flex: 1, gap: 6 },
  trackTitle: { color: '#111827', fontSize: 18, fontWeight: '800', lineHeight: 24 },
  trackMeta: { color: '#6b7280', fontSize: 13, fontWeight: '700' },
  playButton: {
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 13,
    minWidth: 82,
    alignItems: 'center',
  },
  playButtonText: { color: '#fff', fontWeight: '800' },
  trackStatus: { color: '#475569', fontWeight: '700' },
  trackUrl: { color: '#64748b', fontSize: 13 },

  membershipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  membershipChip: { backgroundColor: '#eef2ff', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  membershipChipActive: { backgroundColor: '#dcfce7' },
  membershipText: { color: '#4338ca', fontSize: 12, fontWeight: '800' },
  membershipTextActive: { color: '#166534' },
  membershipHint: { color: '#64748b', fontSize: 13 },

  bottomOverlay: { position: 'absolute', left: 0, right: 0, bottom: 0, gap: 12 },
  bottomSheetCard: {
    backgroundColor: 'rgba(248,250,252,0.99)',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 18,
    gap: 12,
    borderTopWidth: 1,
    borderColor: 'rgba(148,163,184,0.22)',
  },
  sheetHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sheetTitle: { color: '#0f172a', fontSize: 18, fontWeight: '800' },
  sheetCloseButton: {
    width: 32,
    height: 32,
    borderRadius: 999,
    backgroundColor: '#e2e8f0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetCloseText: { color: '#334155', fontSize: 16, fontWeight: '800' },
  sheetInput: {
    backgroundColor: '#ffffff',
    borderColor: '#dbe2ea',
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 13,
    color: '#111827',
  },
  multiline: { minHeight: 88, textAlignVertical: 'top' },
  sheetPrimaryButton: {
    backgroundColor: '#111827',
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetPrimaryButtonText: { color: '#f8fafc', fontWeight: '800' },
  sheetSecondaryButton: {
    backgroundColor: '#e2e8f0',
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetSecondaryButtonText: { color: '#334155', fontWeight: '800' },
  sheetCreateWrap: { gap: 12 },
  deleteButton: {
    backgroundColor: '#fff1f2',
    borderColor: '#fecdd3',
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 12,
    alignItems: 'center',
  },
  deleteButtonText: { color: '#be123c', fontWeight: '800' },

  playlistRow: { gap: 10 },
  playlistChip: { paddingHorizontal: 14, paddingVertical: 11, borderRadius: 999, backgroundColor: '#eef2ff' },
  playlistChipActive: { backgroundColor: '#111827' },
  playlistChipText: { color: '#4338ca', fontWeight: '800' },
  playlistChipTextActive: { color: '#fff' },
  playlistList: { maxHeight: 280 },
  playlistListInner: { gap: 0, paddingBottom: 4 },
  playlistListItem: {
    backgroundColor: '#ffffff',
    borderRadius: 0,
    borderWidth: 1,
    borderColor: '#dbe2ea',
    paddingHorizontal: 14,
    paddingVertical: 14,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  playlistListItemActive: { backgroundColor: '#111827', borderColor: '#111827' },
  playlistListTitle: { color: '#0f172a', fontSize: 15, fontWeight: '800' },
  playlistListTitleActive: { color: '#fff' },
  playlistListMeta: { color: '#64748b', fontSize: 12, marginTop: 4, fontWeight: '700' },
  playlistListMetaActive: { color: '#cbd5e1' },
  playlistListChevron: { color: '#94a3b8', fontSize: 18, fontWeight: '700' },
  playlistListChevronActive: { color: '#f8fafc' },

  nowPlayingDock: {
    borderRadius: 28,
    paddingHorizontal: 18,
    paddingVertical: 16,
    gap: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    marginHorizontal: 16,
  },
  nowPlayingTextWrap: { gap: 4 },
  nowPlayingEyebrow: {
    color: '#f59e0b',
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 1.1,
    textTransform: 'uppercase',
  },
  nowPlayingTitle: { color: '#fff', fontSize: 20, fontWeight: '800' },
  nowPlayingBody: { color: '#cbd5e1', fontSize: 14 },
  seekWrap: { gap: 8 },
  seekSlider: { width: '100%', height: 32 },
  seekTimeRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  seekTimeText: { color: '#dbeafe', fontSize: 12, fontWeight: '800' },

  playerModeRow: { flexDirection: 'row', gap: 8 },
  playerModeChip: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  playerModeChipActive: { backgroundColor: '#fff7ed' },
  playerModeText: { color: '#dbeafe', fontSize: 13, fontWeight: '800' },
  playerModeTextActive: { color: '#9a3412' },

  transportRow: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  transportButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  transportButtonPrimary: { backgroundColor: '#f97316' },
  transportButtonDisabled: { opacity: 0.35 },
  transportButtonText: { color: '#e5eefc', fontSize: 14, fontWeight: '800' },
  transportButtonPrimaryText: { color: '#fff7ed' },

  bottomMenuBar: {
    minHeight: 76,
    backgroundColor: 'rgba(9,16,30,0.96)',
    borderTopWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  menuAction: {
    minWidth: 104,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 2,
  },
  menuActionActive: { backgroundColor: 'rgba(249,115,22,0.16)' },
  menuActionIcon: { color: '#f8fafc', fontSize: 24, fontWeight: '800', lineHeight: 28 },
  menuActionIconActive: { color: '#fb923c' },
  menuActionLabel: { color: '#cbd5e1', fontSize: 12, fontWeight: '700' },
  menuActionLabelActive: { color: '#fff7ed' },
});
