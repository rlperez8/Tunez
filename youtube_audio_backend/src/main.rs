use std::{
    env,
    net::SocketAddr,
    path::{Path as StdPath, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    extract::{Path as AxumPath, Query, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{self, CONTENT_LENGTH, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::{Deserialize, Serialize};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
    process::Command,
    sync::Mutex,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};
use tracing::info;
use uuid::Uuid;

#[derive(Clone)]
struct AppState {
    download_dir: PathBuf,
    library_file: PathBuf,
    library: Arc<Mutex<LibraryStore>>,
    yt_dlp_bin: String,
    ffmpeg_bin: Option<String>,
}

#[derive(Deserialize)]
struct DownloadRequest {
    url: String,
    audio_format: Option<String>,
}

#[derive(Deserialize)]
struct CreatePlaylistRequest {
    name: String,
}

#[derive(Deserialize)]
struct PlaylistTrackRequest {
    track_id: Uuid,
}

#[derive(Deserialize)]
struct StreamQuery {
    mode: Option<String>,
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    download_dir: String,
    library_file: String,
    yt_dlp_bin: String,
    yt_dlp_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Track {
    id: Uuid,
    title: String,
    source_url: String,
    audio_format: String,
    output_dir: String,
    saved_files: Vec<String>,
    #[serde(default)]
    duration_seconds: Option<f64>,
    added_at_unix: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Playlist {
    id: Uuid,
    name: String,
    #[serde(default)]
    track_ids: Vec<Uuid>,
    created_at_unix: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LibraryStore {
    #[serde(default)]
    tracks: Vec<Track>,
    #[serde(default)]
    playlists: Vec<Playlist>,
}

#[derive(Serialize)]
struct DownloadResponse {
    track: Track,
}

#[derive(Serialize)]
struct TracksResponse {
    tracks: Vec<Track>,
}

#[derive(Serialize)]
struct PlaylistsResponse {
    playlists: Vec<Playlist>,
}

#[derive(Serialize)]
struct LibraryResponse {
    tracks: Vec<Track>,
    playlists: Vec<Playlist>,
}

#[derive(Serialize)]
struct PlaylistResponse {
    playlist: Playlist,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

#[derive(Debug)]
enum AppError {
    BadRequest(String),
    NotFound(String),
    RangeNotSatisfiable(String),
    DependencyMissing(String),
    DownloadFailed(String),
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRequest(message) => write!(f, "{message}"),
            Self::NotFound(message) => write!(f, "{message}"),
            Self::RangeNotSatisfiable(message) => write!(f, "{message}"),
            Self::DependencyMissing(message) => write!(f, "{message}"),
            Self::DownloadFailed(message) => write!(f, "{message}"),
            Self::Io(err) => write!(f, "{err}"),
            Self::Json(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<serde_json::Error> for AppError {
    fn from(value: serde_json::Error) -> Self {
        Self::Json(value)
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
            Self::NotFound(message) => (StatusCode::NOT_FOUND, message),
            Self::RangeNotSatisfiable(message) => (StatusCode::RANGE_NOT_SATISFIABLE, message),
            Self::DependencyMissing(message) => (StatusCode::FAILED_DEPENDENCY, message),
            Self::DownloadFailed(message) => (StatusCode::BAD_GATEWAY, message),
            Self::Io(err) => (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
            Self::Json(err) => (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
        };

        (status, Json(ErrorResponse { error: message })).into_response()
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "youtube_audio_backend=info,tower_http=info".into()),
        )
        .init();

    let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let port = env::var("PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3000);
    let configured_download_dir =
        PathBuf::from(env::var("DOWNLOAD_DIR").unwrap_or_else(|_| "downloads".into()));
    let download_dir = resolve_configured_path(&configured_download_dir);
    let yt_dlp_bin = env::var("YT_DLP_BIN").unwrap_or_else(|_| "yt-dlp".into());
    let ffmpeg_bin = env::var("FFMPEG_BIN")
        .ok()
        .filter(|value| !value.trim().is_empty());
    let library_file = download_dir.join("library.json");

    fs::create_dir_all(&download_dir).await?;
    let library = load_library(&library_file, &download_dir, ffmpeg_bin.as_deref()).await?;

    let state = AppState {
        download_dir,
        library_file,
        library: Arc::new(Mutex::new(library)),
        yt_dlp_bin,
        ffmpeg_bin,
    };

    let app = Router::new()
        .route("/health", get(health))
        .route("/library", get(get_library))
        .route("/tracks", get(get_tracks))
        .route("/playlists", get(get_playlists).post(create_playlist))
        .route("/playlists/{id}", delete(delete_playlist))
        .route("/playlists/{id}/tracks", post(add_track_to_playlist))
        .route(
            "/playlists/{playlist_id}/tracks/{track_id}",
            delete(remove_track_from_playlist),
        )
        .route("/tracks/{id}/stream", get(stream_track))
        .route("/download", post(download_audio))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    info!("listening on http://{addr}");

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;

    Ok(())
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    let yt_dlp_available = Command::new(&state.yt_dlp_bin)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map(|status| status.success())
        .unwrap_or(false);

    Json(HealthResponse {
        status: "ok",
        download_dir: state.download_dir.display().to_string(),
        library_file: state.library_file.display().to_string(),
        yt_dlp_bin: state.yt_dlp_bin.clone(),
        yt_dlp_available,
    })
}

async fn get_library(State(state): State<AppState>) -> Json<LibraryResponse> {
    let library = state.library.lock().await;
    Json(LibraryResponse {
        tracks: sorted_tracks(&library.tracks),
        playlists: sorted_playlists(&library.playlists),
    })
}

async fn get_tracks(State(state): State<AppState>) -> Json<TracksResponse> {
    let library = state.library.lock().await;
    Json(TracksResponse {
        tracks: sorted_tracks(&library.tracks),
    })
}

async fn get_playlists(State(state): State<AppState>) -> Json<PlaylistsResponse> {
    let library = state.library.lock().await;
    Json(PlaylistsResponse {
        playlists: sorted_playlists(&library.playlists),
    })
}

async fn create_playlist(
    State(state): State<AppState>,
    Json(payload): Json<CreatePlaylistRequest>,
) -> Result<Json<PlaylistResponse>, AppError> {
    let name = payload.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("playlist name is required".into()));
    }

    let playlist = mutate_library(&state, |library| {
        if library
            .playlists
            .iter()
            .any(|playlist| playlist.name.eq_ignore_ascii_case(name))
        {
            return Err(AppError::BadRequest(
                "a playlist with that name already exists".into(),
            ));
        }

        let playlist = Playlist {
            id: Uuid::new_v4(),
            name: name.to_string(),
            track_ids: Vec::new(),
            created_at_unix: current_unix_timestamp(),
        };
        library.playlists.push(playlist.clone());
        Ok(playlist)
    })
    .await?;

    Ok(Json(PlaylistResponse { playlist }))
}

async fn delete_playlist(
    AxumPath(id): AxumPath<Uuid>,
    State(state): State<AppState>,
) -> Result<StatusCode, AppError> {
    mutate_library(&state, |library| {
        let before_len = library.playlists.len();
        library.playlists.retain(|playlist| playlist.id != id);
        if library.playlists.len() == before_len {
            return Err(AppError::NotFound("playlist was not found".into()));
        }
        Ok(())
    })
    .await?;

    Ok(StatusCode::NO_CONTENT)
}

async fn add_track_to_playlist(
    AxumPath(id): AxumPath<Uuid>,
    State(state): State<AppState>,
    Json(payload): Json<PlaylistTrackRequest>,
) -> Result<Json<PlaylistResponse>, AppError> {
    let playlist = mutate_library(&state, |library| {
        if !library
            .tracks
            .iter()
            .any(|track| track.id == payload.track_id)
        {
            return Err(AppError::NotFound("track was not found".into()));
        }

        let playlist = library
            .playlists
            .iter_mut()
            .find(|playlist| playlist.id == id)
            .ok_or_else(|| AppError::NotFound("playlist was not found".into()))?;

        if !playlist.track_ids.contains(&payload.track_id) {
            playlist.track_ids.push(payload.track_id);
        }

        Ok(playlist.clone())
    })
    .await?;

    Ok(Json(PlaylistResponse { playlist }))
}

async fn remove_track_from_playlist(
    AxumPath((playlist_id, track_id)): AxumPath<(Uuid, Uuid)>,
    State(state): State<AppState>,
) -> Result<Json<PlaylistResponse>, AppError> {
    let playlist = mutate_library(&state, |library| {
        let playlist = library
            .playlists
            .iter_mut()
            .find(|playlist| playlist.id == playlist_id)
            .ok_or_else(|| AppError::NotFound("playlist was not found".into()))?;

        playlist.track_ids.retain(|id| *id != track_id);
        Ok(playlist.clone())
    })
    .await?;

    Ok(Json(PlaylistResponse { playlist }))
}

async fn stream_track(
    AxumPath(id): AxumPath<Uuid>,
    Query(query): Query<StreamQuery>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let track = {
        let library = state.library.lock().await;
        library.tracks.iter().find(|track| track.id == id).cloned()
    }
    .ok_or_else(|| AppError::NotFound("track was not found in the library".into()))?;

    let file_path = resolve_stream_path(&state, &track, query.mode.as_deref()).await?;
    let metadata = fs::metadata(&file_path).await?;
    let file_len = metadata.len();
    let byte_range = parse_byte_range(headers.get(header::RANGE), file_len)?;
    let (status, start, end) = match byte_range {
        Some((start, end)) => (StatusCode::PARTIAL_CONTENT, start, end),
        None => (
            StatusCode::OK,
            0,
            file_len.checked_sub(1).unwrap_or_default(),
        ),
    };
    let bytes = read_file_range(&file_path, start, end).await?;
    let content_length = end.saturating_sub(start).saturating_add(1);

    let mut headers = HeaderMap::new();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(audio_content_type(&file_path)),
    );
    if status == StatusCode::PARTIAL_CONTENT {
        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {start}-{end}/{file_len}"))
                .unwrap_or_else(|_| HeaderValue::from_static("bytes */*")),
        );
    }
    headers.insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&content_length.to_string())
            .unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));

    Ok((status, headers, bytes).into_response())
}

async fn download_audio(
    State(state): State<AppState>,
    Json(payload): Json<DownloadRequest>,
) -> Result<Json<DownloadResponse>, AppError> {
    let url = payload.url.trim();
    if url.is_empty() {
        return Err(AppError::BadRequest("url is required".into()));
    }
    if !looks_like_youtube_url(url) {
        return Err(AppError::BadRequest(
            "url must be a valid YouTube watch, short, or shorts URL".into(),
        ));
    }

    let audio_format = payload
        .audio_format
        .as_deref()
        .unwrap_or("mp3")
        .trim()
        .to_lowercase();

    if audio_format.is_empty() {
        return Err(AppError::BadRequest("audio_format cannot be empty".into()));
    }

    let job_id = Uuid::new_v4();
    let job_dir = state.download_dir.join(job_id.to_string());
    fs::create_dir_all(&job_dir).await?;

    let output_template = job_dir.join("%(title).200B [%(id)s].%(ext)s");
    let mut command = Command::new(&state.yt_dlp_bin);
    command
        .arg("--no-playlist")
        .arg("--extract-audio")
        .arg("--audio-format")
        .arg(&audio_format)
        .arg("--output")
        .arg(output_template.as_os_str())
        .arg(url)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(ffmpeg_bin) = &state.ffmpeg_bin {
        command.arg("--ffmpeg-location").arg(ffmpeg_bin);
    }

    let output = command.output().await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::DependencyMissing(format!(
                "`{}` was not found. Install yt-dlp and make sure it is on PATH, or set YT_DLP_BIN.",
                state.yt_dlp_bin
            ))
        } else {
            AppError::Io(err)
        }
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let details = if stderr.is_empty() { stdout } else { stderr };
        return Err(AppError::DownloadFailed(if details.is_empty() {
            "yt-dlp failed without output".into()
        } else {
            details
        }));
    }

    let saved_files = list_files(&job_dir).await?;
    if saved_files.is_empty() {
        return Err(AppError::DownloadFailed(
            "yt-dlp completed, but no audio file was found in the output directory".into(),
        ));
    }

    let duration_seconds = detect_track_duration(state.ffmpeg_bin.as_deref(), &saved_files[0])
        .await
        .ok();

    let track = Track {
        id: job_id,
        title: infer_title_from_path(&saved_files[0]),
        source_url: url.to_string(),
        audio_format,
        output_dir: display_library_path(&job_dir),
        saved_files: saved_files
            .into_iter()
            .map(|path| display_library_path(&path))
            .collect(),
        duration_seconds,
        added_at_unix: current_unix_timestamp(),
    };

    let track = mutate_library(&state, |library| {
        library.tracks.push(track.clone());
        Ok(track.clone())
    })
    .await?;

    Ok(Json(DownloadResponse { track }))
}

async fn list_files(dir: &StdPath) -> Result<Vec<PathBuf>, AppError> {
    let mut files = Vec::new();
    let mut entries = fs::read_dir(dir).await?;

    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        if entry.file_type().await?.is_file() {
            files.push(path);
        }
    }

    files.sort();
    Ok(files)
}

async fn read_file_range(file_path: &StdPath, start: u64, end: u64) -> Result<Vec<u8>, AppError> {
    let mut file = fs::File::open(file_path).await?;
    file.seek(SeekFrom::Start(start)).await?;

    let len = end.saturating_sub(start).saturating_add(1);
    let mut bytes = vec![0u8; len as usize];
    file.read_exact(&mut bytes).await?;
    Ok(bytes)
}

fn parse_byte_range(
    range_header: Option<&HeaderValue>,
    file_len: u64,
) -> Result<Option<(u64, u64)>, AppError> {
    let Some(range_header) = range_header else {
        return Ok(None);
    };

    if file_len == 0 {
        return Err(AppError::RangeNotSatisfiable(
            "cannot serve ranges for an empty file".into(),
        ));
    }

    let range_value = range_header
        .to_str()
        .map_err(|_| AppError::RangeNotSatisfiable("range header was not valid UTF-8".into()))?;

    if !range_value.starts_with("bytes=") {
        return Err(AppError::RangeNotSatisfiable(
            "only byte ranges are supported".into(),
        ));
    }

    let spec = &range_value["bytes=".len()..];
    if spec.contains(',') {
        return Err(AppError::RangeNotSatisfiable(
            "multiple byte ranges are not supported".into(),
        ));
    }

    let (start_str, end_str) = spec.split_once('-').ok_or_else(|| {
        AppError::RangeNotSatisfiable("range header must use the form `bytes=start-end`".into())
    })?;

    let range = if start_str.is_empty() {
        let suffix_len = end_str.parse::<u64>().map_err(|_| {
            AppError::RangeNotSatisfiable("range suffix length was not a valid integer".into())
        })?;
        if suffix_len == 0 {
            return Err(AppError::RangeNotSatisfiable(
                "range suffix length must be greater than zero".into(),
            ));
        }

        let start = file_len.saturating_sub(suffix_len);
        (start, file_len - 1)
    } else {
        let start = start_str.parse::<u64>().map_err(|_| {
            AppError::RangeNotSatisfiable("range start was not a valid integer".into())
        })?;
        if start >= file_len {
            return Err(AppError::RangeNotSatisfiable(
                "range start was beyond the end of the file".into(),
            ));
        }

        let end = if end_str.is_empty() {
            file_len - 1
        } else {
            let requested_end = end_str.parse::<u64>().map_err(|_| {
                AppError::RangeNotSatisfiable("range end was not a valid integer".into())
            })?;
            requested_end.min(file_len - 1)
        };

        if end < start {
            return Err(AppError::RangeNotSatisfiable(
                "range end must be greater than or equal to the start".into(),
            ));
        }

        (start, end)
    };

    Ok(Some(range))
}

fn looks_like_youtube_url(url: &str) -> bool {
    let lowercase = url.to_ascii_lowercase();
    lowercase.contains("youtube.com/watch")
        || lowercase.contains("youtu.be/")
        || lowercase.contains("youtube.com/shorts/")
}

async fn load_library(
    library_file: &StdPath,
    download_dir: &StdPath,
    ffmpeg_bin: Option<&str>,
) -> Result<LibraryStore, AppError> {
    if !fs::try_exists(library_file).await? {
        return Ok(LibraryStore::default());
    }

    let contents = fs::read_to_string(library_file).await?;
    if contents.trim().is_empty() {
        return Ok(LibraryStore::default());
    }

    let mut library: LibraryStore = serde_json::from_str(&contents)?;
    let mut library_changed = false;

    for track in &mut library.tracks {
        if track.duration_seconds.is_some() {
            continue;
        }

        let Some(source_path) = track
            .saved_files
            .first()
            .map(PathBuf::from)
            .map(|path| resolve_library_path(&path))
        else {
            continue;
        };

        if !source_path.starts_with(download_dir) {
            continue;
        }

        if let Ok(duration_seconds) = detect_track_duration(ffmpeg_bin, &source_path).await {
            track.duration_seconds = Some(duration_seconds);
            library_changed = true;
        }
    }

    for playlist in &mut library.playlists {
        playlist.track_ids.sort();
        playlist.track_ids.dedup();
    }

    if library_changed {
        fs::write(library_file, serde_json::to_vec_pretty(&library)?).await?;
    }

    Ok(library)
}

async fn mutate_library<T, F>(state: &AppState, mutator: F) -> Result<T, AppError>
where
    F: FnOnce(&mut LibraryStore) -> Result<T, AppError>,
{
    let (result, serialized) = {
        let mut library = state.library.lock().await;
        let result = mutator(&mut library)?;
        let serialized = serde_json::to_vec_pretty(&*library)?;
        (result, serialized)
    };

    fs::write(&state.library_file, serialized).await?;
    Ok(result)
}

fn infer_title_from_path(path: &StdPath) -> String {
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Unknown Track");

    if stem.ends_with(']') {
        if let Some((title, _)) = stem.rsplit_once(" [") {
            return title.to_string();
        }
    }

    stem.to_string()
}

fn app_base_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn resolve_configured_path(path: &StdPath) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        app_base_dir().join(path)
    }
}

fn resolve_library_path(path: &StdPath) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        app_base_dir().join(path)
    }
}

fn display_library_path(path: &StdPath) -> String {
    let base_dir = app_base_dir();
    path.strip_prefix(&base_dir)
        .unwrap_or(path)
        .display()
        .to_string()
}

fn current_unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn audio_content_type(path: &StdPath) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp3" => "audio/mpeg",
        "m4a" | "mp4" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "webm" => "audio/webm",
        _ => "application/octet-stream",
    }
}

fn sorted_tracks(tracks: &[Track]) -> Vec<Track> {
    let mut tracks = tracks.to_vec();
    tracks.sort_by(|left, right| right.added_at_unix.cmp(&left.added_at_unix));
    tracks
}

fn sorted_playlists(playlists: &[Playlist]) -> Vec<Playlist> {
    let mut playlists = playlists.to_vec();
    playlists.sort_by(|left, right| {
        left.name
            .to_ascii_lowercase()
            .cmp(&right.name.to_ascii_lowercase())
    });
    playlists
}

async fn resolve_stream_path(
    state: &AppState,
    track: &Track,
    mode: Option<&str>,
) -> Result<PathBuf, AppError> {
    let source_path = track
        .saved_files
        .first()
        .map(PathBuf::from)
        .map(|path| resolve_library_path(&path))
        .ok_or_else(|| AppError::NotFound("track has no saved audio file".into()))?;

    validate_track_path(state, &source_path).await?;

    match mode
        .unwrap_or("original")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "" | "original" => Ok(source_path),
        "screwed" => get_or_create_screwed_version(state, &source_path).await,
        "bass_boost" | "bassboost" => get_or_create_bass_boost_version(state, &source_path).await,
        _ => Err(AppError::BadRequest(
            "unsupported stream mode. Use `original`, `screwed`, or `bass_boost`.".into(),
        )),
    }
}

async fn validate_track_path(state: &AppState, file_path: &StdPath) -> Result<(), AppError> {
    if !file_path.starts_with(&state.download_dir) {
        return Err(AppError::BadRequest(
            "track file is outside the download directory".into(),
        ));
    }

    if !fs::try_exists(file_path).await? {
        return Err(AppError::NotFound(
            "track file no longer exists on disk".into(),
        ));
    }

    Ok(())
}

async fn get_or_create_screwed_version(
    state: &AppState,
    source_path: &StdPath,
) -> Result<PathBuf, AppError> {
    let output_path = screwed_output_path(source_path);
    if fs::try_exists(&output_path).await? {
        return Ok(output_path);
    }

    let ffmpeg_bin = state.ffmpeg_bin.as_deref().unwrap_or("ffmpeg");
    let sample_rate = detect_sample_rate(state, source_path).await?;
    let filter = format!("asetrate={sample_rate}*0.79,aresample={sample_rate}");
    let output = Command::new(ffmpeg_bin)
        .arg("-y")
        .arg("-i")
        .arg(source_path)
        .arg("-vn")
        .arg("-filter:a")
        .arg(&filter)
        .arg("-acodec")
        .arg("libmp3lame")
        .arg("-q:a")
        .arg("2")
        .arg(&output_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                AppError::DependencyMissing(format!(
                    "`{ffmpeg_bin}` was not found. Install ffmpeg and make sure it is on PATH, or set FFMPEG_BIN."
                ))
            } else {
                AppError::Io(err)
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let details = if stderr.is_empty() { stdout } else { stderr };
        return Err(AppError::DownloadFailed(if details.is_empty() {
            "ffmpeg failed to generate the screwed audio version".into()
        } else {
            details
        }));
    }

    validate_track_path(state, &output_path).await?;
    Ok(output_path)
}

async fn get_or_create_bass_boost_version(
    state: &AppState,
    source_path: &StdPath,
) -> Result<PathBuf, AppError> {
    let output_path = bass_boost_output_path(source_path);
    if fs::try_exists(&output_path).await? {
        return Ok(output_path);
    }

    let ffmpeg_bin = state.ffmpeg_bin.as_deref().unwrap_or("ffmpeg");
    let filter = "bass=g=8:f=110:w=0.7,volume=1.05";
    let output = Command::new(ffmpeg_bin)
        .arg("-y")
        .arg("-i")
        .arg(source_path)
        .arg("-vn")
        .arg("-filter:a")
        .arg(filter)
        .arg("-acodec")
        .arg("libmp3lame")
        .arg("-q:a")
        .arg("2")
        .arg(&output_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                AppError::DependencyMissing(format!(
                    "`{ffmpeg_bin}` was not found. Install ffmpeg and make sure it is on PATH, or set FFMPEG_BIN."
                ))
            } else {
                AppError::Io(err)
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let details = if stderr.is_empty() { stdout } else { stderr };
        return Err(AppError::DownloadFailed(if details.is_empty() {
            "ffmpeg failed to generate the bass boosted audio version".into()
        } else {
            details
        }));
    }

    validate_track_path(state, &output_path).await?;
    Ok(output_path)
}

fn screwed_output_path(source_path: &StdPath) -> PathBuf {
    let stem = source_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("track");
    source_path.with_file_name(format!("{stem}__screwed.mp3"))
}

fn bass_boost_output_path(source_path: &StdPath) -> PathBuf {
    let stem = source_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("track");
    source_path.with_file_name(format!("{stem}__bass_boost.mp3"))
}

async fn detect_sample_rate(state: &AppState, source_path: &StdPath) -> Result<u32, AppError> {
    let ffprobe_bin = ffprobe_bin_from(state.ffmpeg_bin.as_deref());
    let output = Command::new(&ffprobe_bin)
        .arg("-v")
        .arg("error")
        .arg("-select_streams")
        .arg("a:0")
        .arg("-show_entries")
        .arg("stream=sample_rate")
        .arg("-of")
        .arg("default=noprint_wrappers=1:nokey=1")
        .arg(source_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                AppError::DependencyMissing(format!(
                    "`{ffprobe_bin}` was not found. Install ffmpeg/ffprobe and make sure it is on PATH, or set FFMPEG_BIN."
                ))
            } else {
                AppError::Io(err)
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(AppError::DownloadFailed(if stderr.is_empty() {
            "ffprobe failed while reading the source sample rate".into()
        } else {
            stderr
        }));
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    stdout.parse::<u32>().map_err(|_| {
        AppError::DownloadFailed(format!(
            "ffprobe returned an invalid sample rate value: `{stdout}`"
        ))
    })
}

async fn detect_track_duration(
    ffmpeg_bin: Option<&str>,
    source_path: &StdPath,
) -> Result<f64, AppError> {
    let ffprobe_bin = ffprobe_bin_from(ffmpeg_bin);
    let output = Command::new(&ffprobe_bin)
        .arg("-v")
        .arg("error")
        .arg("-show_entries")
        .arg("format=duration")
        .arg("-of")
        .arg("default=noprint_wrappers=1:nokey=1")
        .arg(source_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                AppError::DependencyMissing(format!(
                    "`{ffprobe_bin}` was not found. Install ffmpeg/ffprobe and make sure it is on PATH, or set FFMPEG_BIN."
                ))
            } else {
                AppError::Io(err)
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(AppError::DownloadFailed(if stderr.is_empty() {
            "ffprobe failed while reading the source duration".into()
        } else {
            stderr
        }));
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    stdout.parse::<f64>().map_err(|_| {
        AppError::DownloadFailed(format!(
            "ffprobe returned an invalid duration value: `{stdout}`"
        ))
    })
}

fn ffprobe_bin_from(ffmpeg_bin: Option<&str>) -> String {
    if let Some(ffmpeg_bin) = ffmpeg_bin {
        let ffmpeg_path = StdPath::new(ffmpeg_bin);
        if ffmpeg_path
            .file_name()
            .and_then(|value| value.to_str())
            .map(|value| value.eq_ignore_ascii_case("ffmpeg.exe"))
            .unwrap_or(false)
        {
            return ffmpeg_path
                .with_file_name("ffprobe.exe")
                .display()
                .to_string();
        }

        return ffmpeg_bin.to_string();
    }

    "ffprobe".to_string()
}
