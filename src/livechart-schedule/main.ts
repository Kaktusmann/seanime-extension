/// <reference path="./plugin.d.ts" />
/// <reference path="./system.d.ts" />
/// <reference path="./app.d.ts" />
/// <reference path="./core.d.ts" />

interface LcTrack {
    languageCode: string
    shortLabel: string
    category: string
}

interface LcSchedule {
    databaseId: string
    title: string
    shortTitle: string
    isJapan: boolean
    networkName: string | null
    tracks: LcTrack[]
    releaseStatus: string | null
    nextEpisodeNumber: number | null
    nextEpisodeDate: string | null
}

function init() {
    $app.onAnimeScheduleItems((e) => {
        const MAPPING_KEY = "livechart.mapping"
        const SCHEDULES_KEY = "livechart.schedules"
        const OVERRIDE_KEY = "livechart.override"
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const GLOBAL_MODE_KEY = "livechart.globalMode"
        const GLOBAL_DUB_ENABLED_KEY = "livechart.globalDubEnabled"
        const GLOBAL_DUB_LANG_KEY = "livechart.globalDubLanguage"
        const mapping = $storage.get<Record<string, { id: string | null; checkedAt: number }>>(MAPPING_KEY) || {}
        const schedulesCache = $storage.get<Record<string, { fetchedAt: number; schedules: LcSchedule[] }>>(SCHEDULES_KEY) || {}
        const overrides = $storage.get<Record<string, string>>(OVERRIDE_KEY) || {}
        const globalMode = $storage.get<string>(GLOBAL_MODE_KEY) || "japan"
        const globalDubEnabled = $storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true
        const globalDubLanguage = $storage.get<string>(GLOBAL_DUB_LANG_KEY) || ""
        const recentAirTimes = $storage.get<Record<string, number>>(RECENT_AIR_KEY) || {}
        const nowSecondsForRecording = Math.floor(Date.now() / 1000)
        let recentAirTimesChanged = false

        // This hook is the only one that revisits already-aired episodes (via
        // AniList's "Previous" bucket), recalculating the per-anime offset
        // fresh from whatever's currently "next" every time it runs. That
        // offset isn't perfectly identical week to week even for a normally
        // airing show, so reapplying it can drift an already-passed episode's
        // recorded time later than reality - which would re-hide it in
        // Continue Watching. Once an episode's recorded time is already in
        // the past, never push it back into the future.
        function recordRecentAirTime(mediaId: number, episodeNumber: number, seconds: number) {
            const key = `${mediaId}-${episodeNumber}`
            const existing = recentAirTimes[key]
            if (existing === seconds) return
            if (existing !== undefined && existing <= nowSecondsForRecording && seconds > existing) return
            recentAirTimes[key] = seconds
            recentAirTimesChanged = true
        }

        function pickSchedule(mediaId: number, schedules: LcSchedule[], info?: { dubFallback?: boolean }): LcSchedule | null {
            if (!schedules.length) return null

            const overrideId = overrides[String(mediaId)]
            if (overrideId === "__anilist_only__") return null
            if (overrideId) {
                const chosen = schedules.find(s => s.databaseId === overrideId)
                if (chosen) return chosen
            }

            const jp = schedules.find(s => s.isJapan) || null
            if (globalMode === "japan") return jp || schedules[0]

            const nonJp = schedules.filter(s => !s.isJapan)
            if (globalDubEnabled && globalDubLanguage) {
                const dub = nonJp.find(s => s.tracks.some(t => t.category === "AURAL" && t.languageCode === globalDubLanguage) && s.nextEpisodeDate != null && s.nextEpisodeNumber != null)
                if (dub) return dub
                if (info) info.dubFallback = true
            }
            const subCandidates = nonJp.filter(s => s.tracks.some(t => t.category === "TEXTUAL"))
            // LiveChart's releaseSchedules aren't returned in any meaningful
            // order, so blindly taking the first "sub" match is arbitrary and
            // can land on a regional pickup (e.g. Muse Asia, BiliBili) with
            // different timing than the actual major simulcast platform -
            // prefer well-known global platforms deterministically instead.
            const preferredNetworks = ["Crunchyroll", "Netflix", "HIDIVE", "Disney+", "Funimation"]
            const sub = preferredNetworks.map(n => subCandidates.find(s => s.networkName === n)).find(s => s) || subCandidates[0]
            return sub || nonJp[0] || jp || schedules[0]
        }

        const itemsByMedia: Record<string, $app.Anime_ScheduleItem[]> = {}
        for (const item of e.items || []) {
            const key = String(item.mediaId)
            if (!itemsByMedia[key]) itemsByMedia[key] = []
            itemsByMedia[key].push(item)
        }

        for (const key of Object.keys(itemsByMedia)) {
            try {
                const mediaId = Number(key)
                const items = itemsByMedia[key]

                const mappingEntry = mapping[key]
                const lcId = mappingEntry ? mappingEntry.id : null
                if (!lcId) continue

                const scheduleEntry = schedulesCache[lcId]
                const schedules = scheduleEntry ? scheduleEntry.schedules : null
                if (!schedules || !schedules.length) continue

                const scheduleInfo: { dubFallback?: boolean } = {}
                const chosen = pickSchedule(mediaId, schedules, scheduleInfo)
                if (!chosen || chosen.nextEpisodeDate == null || chosen.nextEpisodeNumber == null) continue
                const chosenMs = new Date(chosen.nextEpisodeDate).getTime()
                if (isNaN(chosenMs)) continue
                const chosenSeconds = Math.floor(chosenMs / 1000)

                let anchorRaw: number | null = null
                for (const it of items) {
                    if (it.episodeNumber !== chosen.nextEpisodeNumber || !it.dateTime) continue
                    const t = Date.parse(it.dateTime)
                    if (!isNaN(t)) { anchorRaw = Math.floor(t / 1000); break }
                }
                if (anchorRaw == null) continue
                const offsetSeconds = chosenSeconds - anchorRaw

                for (const it of items) {
                    if (!it.dateTime) continue
                    const t = Date.parse(it.dateTime)
                    if (isNaN(t)) continue
                    const newSeconds = Math.floor(t / 1000) + offsetSeconds
                    const d = new Date(newSeconds * 1000)
                    it.dateTime = d.toISOString()
                    it.time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
                    recordRecentAirTime(mediaId, it.episodeNumber, newSeconds)
                    if (scheduleInfo.dubFallback && it.title.indexOf("⚠️") !== 0) it.title = `⚠️ ${it.title}`
                }
            } catch (err) {
                // keep this anime's rows at their original AniList-derived times
            }
        }
        if (recentAirTimesChanged) $storage.set(RECENT_AIR_KEY, recentAirTimes)
        e.next()
    })

    function mutateAnimeCollectionEvent(e: { next(): void; animeCollection?: $app.AL_AnimeCollection }) {
        const MAPPING_KEY = "livechart.mapping"
        const SCHEDULES_KEY = "livechart.schedules"
        const OVERRIDE_KEY = "livechart.override"
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const GLOBAL_MODE_KEY = "livechart.globalMode"
        const GLOBAL_DUB_ENABLED_KEY = "livechart.globalDubEnabled"
        const GLOBAL_DUB_LANG_KEY = "livechart.globalDubLanguage"

        const mapping = $storage.get<Record<string, { id: string | null; checkedAt: number }>>(MAPPING_KEY) || {}
        const schedulesCache = $storage.get<Record<string, { fetchedAt: number; schedules: LcSchedule[] }>>(SCHEDULES_KEY) || {}
        const overrides = $storage.get<Record<string, string>>(OVERRIDE_KEY) || {}
        const globalMode = $storage.get<string>(GLOBAL_MODE_KEY) || "japan"
        const globalDubEnabled = $storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true
        const globalDubLanguage = $storage.get<string>(GLOBAL_DUB_LANG_KEY) || ""
        const recentAirTimes = $storage.get<Record<string, number>>(RECENT_AIR_KEY) || {}
        let recentAirTimesChanged = false

        function recordRecentAirTime(mediaId: number, episodeNumber: number, seconds: number) {
            const key = `${mediaId}-${episodeNumber}`
            if (recentAirTimes[key] === seconds) return
            recentAirTimes[key] = seconds
            recentAirTimesChanged = true
        }

        function pickSchedule(mediaId: number, schedules: LcSchedule[], info?: { dubFallback?: boolean }): LcSchedule | null {
            if (!schedules.length) return null

            const overrideId = overrides[String(mediaId)]
            if (overrideId === "__anilist_only__") return null
            if (overrideId) {
                const chosen = schedules.find(s => s.databaseId === overrideId)
                if (chosen) return chosen
            }

            const jp = schedules.find(s => s.isJapan) || null
            if (globalMode === "japan") return jp || schedules[0]

            const nonJp = schedules.filter(s => !s.isJapan)
            if (globalDubEnabled && globalDubLanguage) {
                const dub = nonJp.find(s => s.tracks.some(t => t.category === "AURAL" && t.languageCode === globalDubLanguage) && s.nextEpisodeDate != null && s.nextEpisodeNumber != null)
                if (dub) return dub
                if (info) info.dubFallback = true
            }
            const subCandidates = nonJp.filter(s => s.tracks.some(t => t.category === "TEXTUAL"))
            // LiveChart's releaseSchedules aren't returned in any meaningful
            // order, so blindly taking the first "sub" match is arbitrary and
            // can land on a regional pickup (e.g. Muse Asia, BiliBili) with
            // different timing than the actual major simulcast platform -
            // prefer well-known global platforms deterministically instead.
            const preferredNetworks = ["Crunchyroll", "Netflix", "HIDIVE", "Disney+", "Funimation"]
            const sub = preferredNetworks.map(n => subCandidates.find(s => s.networkName === n)).find(s => s) || subCandidates[0]
            return sub || nonJp[0] || jp || schedules[0]
        }

        function resolveNextEpisodeInfo(mediaId: number, anilistEpisodeNumber: number, rawSeconds: number | null, allowEarlierEpisodeOverride: boolean): { episode: number; seconds: number } | null {
            if (!mediaId || !anilistEpisodeNumber) return null

            const mappingEntry = mapping[String(mediaId)]
            const lcId = mappingEntry ? mappingEntry.id : null
            if (!lcId) return null

            const scheduleEntry = schedulesCache[lcId]
            const schedules = scheduleEntry ? scheduleEntry.schedules : null
            if (!schedules || !schedules.length) return null

            const chosen = pickSchedule(mediaId, schedules)
            if (!chosen) return null

            if (chosen.nextEpisodeDate != null && chosen.nextEpisodeNumber != null) {
                const t = new Date(chosen.nextEpisodeDate).getTime()
                const matchesExactly = chosen.nextEpisodeNumber === anilistEpisodeNumber
                // LiveChart keeps a just-released episode as "next" for hours after it airs;
                // rolling AniList back to it then would mark an aired episode as unaired.
                const isEarlierAndUpcoming = allowEarlierEpisodeOverride && chosen.nextEpisodeNumber < anilistEpisodeNumber && t > Date.now()
                if (!isNaN(t) && (matchesExactly || isEarlierAndUpcoming)) return { episode: chosen.nextEpisodeNumber, seconds: Math.floor(t / 1000) }
            }

            if (!chosen.isJapan && rawSeconds != null) {
                const jp = schedules.find(s => s.isJapan)
                if (jp && jp.nextEpisodeDate != null && chosen.nextEpisodeDate != null && jp.nextEpisodeNumber === chosen.nextEpisodeNumber) {
                    const jpMs = new Date(jp.nextEpisodeDate).getTime()
                    const chosenMs = new Date(chosen.nextEpisodeDate).getTime()
                    if (!isNaN(jpMs) && !isNaN(chosenMs)) {
                        return { episode: anilistEpisodeNumber, seconds: rawSeconds + Math.round((chosenMs - jpMs) / 1000) }
                    }
                }
            }

            return null
        }

        const lists = e.animeCollection && e.animeCollection.MediaListCollection && e.animeCollection.MediaListCollection.lists
        if (lists) {
            const nowSeconds = Math.floor(Date.now() / 1000)
            for (const list of lists) {
                if (!list || !list.entries) continue
                for (const entry of list.entries) {
                    const media = entry && entry.media
                    if (!media || !media.nextAiringEpisode) continue
                    try {
                        const result = resolveNextEpisodeInfo(media.id, media.nextAiringEpisode.episode, media.nextAiringEpisode.airingAt, true)
                        if (result != null) {
                            media.nextAiringEpisode.episode = result.episode
                            media.nextAiringEpisode.airingAt = result.seconds
                            media.nextAiringEpisode.timeUntilAiring = result.seconds - nowSeconds
                            recordRecentAirTime(media.id, result.episode, result.seconds)
                        }
                    } catch (err) {
                        // keep this entry's original AniList-derived time
                    }
                }
            }
        }
        if (recentAirTimesChanged) $storage.set(RECENT_AIR_KEY, recentAirTimes)
        e.next()
    }

    $app.onGetAnimeCollection(mutateAnimeCollectionEvent)
    $app.onGetRawAnimeCollection(mutateAnimeCollectionEvent)
    $app.onGetCachedAnimeCollection(mutateAnimeCollectionEvent)
    $app.onGetCachedRawAnimeCollection(mutateAnimeCollectionEvent)

    $app.onAnimeEntry((e) => {
        const MAPPING_KEY = "livechart.mapping"
        const SCHEDULES_KEY = "livechart.schedules"
        const OVERRIDE_KEY = "livechart.override"
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const GLOBAL_MODE_KEY = "livechart.globalMode"
        const GLOBAL_DUB_ENABLED_KEY = "livechart.globalDubEnabled"
        const GLOBAL_DUB_LANG_KEY = "livechart.globalDubLanguage"

        const mapping = $storage.get<Record<string, { id: string | null; checkedAt: number }>>(MAPPING_KEY) || {}
        const schedulesCache = $storage.get<Record<string, { fetchedAt: number; schedules: LcSchedule[] }>>(SCHEDULES_KEY) || {}
        const overrides = $storage.get<Record<string, string>>(OVERRIDE_KEY) || {}
        const globalMode = $storage.get<string>(GLOBAL_MODE_KEY) || "japan"
        const globalDubEnabled = $storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true
        const globalDubLanguage = $storage.get<string>(GLOBAL_DUB_LANG_KEY) || ""

        function recordRecentAirTime(mediaId: number, episodeNumber: number, seconds: number) {
            const recentAirTimes = $storage.get<Record<string, number>>(RECENT_AIR_KEY) || {}
            const key = `${mediaId}-${episodeNumber}`
            if (recentAirTimes[key] === seconds) return
            recentAirTimes[key] = seconds
            $storage.set(RECENT_AIR_KEY, recentAirTimes)
        }

        function pickSchedule(mediaId: number, schedules: LcSchedule[], info?: { dubFallback?: boolean }): LcSchedule | null {
            if (!schedules.length) return null

            const overrideId = overrides[String(mediaId)]
            if (overrideId === "__anilist_only__") return null
            if (overrideId) {
                const chosen = schedules.find(s => s.databaseId === overrideId)
                if (chosen) return chosen
            }

            const jp = schedules.find(s => s.isJapan) || null
            if (globalMode === "japan") return jp || schedules[0]

            const nonJp = schedules.filter(s => !s.isJapan)
            if (globalDubEnabled && globalDubLanguage) {
                const dub = nonJp.find(s => s.tracks.some(t => t.category === "AURAL" && t.languageCode === globalDubLanguage) && s.nextEpisodeDate != null && s.nextEpisodeNumber != null)
                if (dub) return dub
                if (info) info.dubFallback = true
            }
            const subCandidates = nonJp.filter(s => s.tracks.some(t => t.category === "TEXTUAL"))
            // LiveChart's releaseSchedules aren't returned in any meaningful
            // order, so blindly taking the first "sub" match is arbitrary and
            // can land on a regional pickup (e.g. Muse Asia, BiliBili) with
            // different timing than the actual major simulcast platform -
            // prefer well-known global platforms deterministically instead.
            const preferredNetworks = ["Crunchyroll", "Netflix", "HIDIVE", "Disney+", "Funimation"]
            const sub = preferredNetworks.map(n => subCandidates.find(s => s.networkName === n)).find(s => s) || subCandidates[0]
            return sub || nonJp[0] || jp || schedules[0]
        }

        function resolveNextEpisodeInfo(mediaId: number, anilistEpisodeNumber: number, rawSeconds: number | null, allowEarlierEpisodeOverride: boolean): { episode: number; seconds: number } | null {
            if (!mediaId || !anilistEpisodeNumber) return null

            const mappingEntry = mapping[String(mediaId)]
            const lcId = mappingEntry ? mappingEntry.id : null
            if (!lcId) return null

            const scheduleEntry = schedulesCache[lcId]
            const schedules = scheduleEntry ? scheduleEntry.schedules : null
            if (!schedules || !schedules.length) return null

            const chosen = pickSchedule(mediaId, schedules)
            if (!chosen) return null

            if (chosen.nextEpisodeDate != null && chosen.nextEpisodeNumber != null) {
                const t = new Date(chosen.nextEpisodeDate).getTime()
                const matchesExactly = chosen.nextEpisodeNumber === anilistEpisodeNumber
                // LiveChart keeps a just-released episode as "next" for hours after it airs;
                // rolling AniList back to it then would mark an aired episode as unaired.
                const isEarlierAndUpcoming = allowEarlierEpisodeOverride && chosen.nextEpisodeNumber < anilistEpisodeNumber && t > Date.now()
                if (!isNaN(t) && (matchesExactly || isEarlierAndUpcoming)) return { episode: chosen.nextEpisodeNumber, seconds: Math.floor(t / 1000) }
            }

            if (!chosen.isJapan && rawSeconds != null) {
                const jp = schedules.find(s => s.isJapan)
                if (jp && jp.nextEpisodeDate != null && chosen.nextEpisodeDate != null && jp.nextEpisodeNumber === chosen.nextEpisodeNumber) {
                    const jpMs = new Date(jp.nextEpisodeDate).getTime()
                    const chosenMs = new Date(chosen.nextEpisodeDate).getTime()
                    if (!isNaN(jpMs) && !isNaN(chosenMs)) {
                        return { episode: anilistEpisodeNumber, seconds: rawSeconds + Math.round((chosenMs - jpMs) / 1000) }
                    }
                }
            }

            return null
        }

        const media = e.entry && e.entry.media
        if (media && media.nextAiringEpisode) {
            try {
                const nowSeconds = Math.floor(Date.now() / 1000)
                const result = resolveNextEpisodeInfo(media.id, media.nextAiringEpisode.episode, media.nextAiringEpisode.airingAt, true)
                if (result != null) {
                    media.nextAiringEpisode.episode = result.episode
                    media.nextAiringEpisode.airingAt = result.seconds
                    media.nextAiringEpisode.timeUntilAiring = result.seconds - nowSeconds
                    recordRecentAirTime(media.id, result.episode, result.seconds)
                }
            } catch (err) {
                // keep this entry's original AniList-derived time
            }
        }
        e.next()
    })

    $app.onUpcomingEpisodes((e) => {
        const MAPPING_KEY = "livechart.mapping"
        const SCHEDULES_KEY = "livechart.schedules"
        const OVERRIDE_KEY = "livechart.override"
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const GLOBAL_MODE_KEY = "livechart.globalMode"
        const GLOBAL_DUB_ENABLED_KEY = "livechart.globalDubEnabled"
        const GLOBAL_DUB_LANG_KEY = "livechart.globalDubLanguage"

        const mapping = $storage.get<Record<string, { id: string | null; checkedAt: number }>>(MAPPING_KEY) || {}
        const schedulesCache = $storage.get<Record<string, { fetchedAt: number; schedules: LcSchedule[] }>>(SCHEDULES_KEY) || {}
        const overrides = $storage.get<Record<string, string>>(OVERRIDE_KEY) || {}
        const globalMode = $storage.get<string>(GLOBAL_MODE_KEY) || "japan"
        const globalDubEnabled = $storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true
        const globalDubLanguage = $storage.get<string>(GLOBAL_DUB_LANG_KEY) || ""
        const recentAirTimes = $storage.get<Record<string, number>>(RECENT_AIR_KEY) || {}
        let recentAirTimesChanged = false

        function recordRecentAirTime(mediaId: number, episodeNumber: number, seconds: number) {
            const key = `${mediaId}-${episodeNumber}`
            if (recentAirTimes[key] === seconds) return
            recentAirTimes[key] = seconds
            recentAirTimesChanged = true
        }

        function pickSchedule(mediaId: number, schedules: LcSchedule[], info?: { dubFallback?: boolean }): LcSchedule | null {
            if (!schedules.length) return null

            const overrideId = overrides[String(mediaId)]
            if (overrideId === "__anilist_only__") return null
            if (overrideId) {
                const chosen = schedules.find(s => s.databaseId === overrideId)
                if (chosen) return chosen
            }

            const jp = schedules.find(s => s.isJapan) || null
            if (globalMode === "japan") return jp || schedules[0]

            const nonJp = schedules.filter(s => !s.isJapan)
            if (globalDubEnabled && globalDubLanguage) {
                const dub = nonJp.find(s => s.tracks.some(t => t.category === "AURAL" && t.languageCode === globalDubLanguage) && s.nextEpisodeDate != null && s.nextEpisodeNumber != null)
                if (dub) return dub
                if (info) info.dubFallback = true
            }
            const subCandidates = nonJp.filter(s => s.tracks.some(t => t.category === "TEXTUAL"))
            // LiveChart's releaseSchedules aren't returned in any meaningful
            // order, so blindly taking the first "sub" match is arbitrary and
            // can land on a regional pickup (e.g. Muse Asia, BiliBili) with
            // different timing than the actual major simulcast platform -
            // prefer well-known global platforms deterministically instead.
            const preferredNetworks = ["Crunchyroll", "Netflix", "HIDIVE", "Disney+", "Funimation"]
            const sub = preferredNetworks.map(n => subCandidates.find(s => s.networkName === n)).find(s => s) || subCandidates[0]
            return sub || nonJp[0] || jp || schedules[0]
        }

        function resolveNextEpisodeInfo(mediaId: number, anilistEpisodeNumber: number, rawSeconds: number | null, allowEarlierEpisodeOverride: boolean): { episode: number; seconds: number } | null {
            if (!mediaId || !anilistEpisodeNumber) return null

            const mappingEntry = mapping[String(mediaId)]
            const lcId = mappingEntry ? mappingEntry.id : null
            if (!lcId) return null

            const scheduleEntry = schedulesCache[lcId]
            const schedules = scheduleEntry ? scheduleEntry.schedules : null
            if (!schedules || !schedules.length) return null

            const chosen = pickSchedule(mediaId, schedules)
            if (!chosen) return null

            if (chosen.nextEpisodeDate != null && chosen.nextEpisodeNumber != null) {
                const t = new Date(chosen.nextEpisodeDate).getTime()
                const matchesExactly = chosen.nextEpisodeNumber === anilistEpisodeNumber
                // LiveChart keeps a just-released episode as "next" for hours after it airs;
                // rolling AniList back to it then would mark an aired episode as unaired.
                const isEarlierAndUpcoming = allowEarlierEpisodeOverride && chosen.nextEpisodeNumber < anilistEpisodeNumber && t > Date.now()
                if (!isNaN(t) && (matchesExactly || isEarlierAndUpcoming)) return { episode: chosen.nextEpisodeNumber, seconds: Math.floor(t / 1000) }
            }

            if (!chosen.isJapan && rawSeconds != null) {
                const jp = schedules.find(s => s.isJapan)
                if (jp && jp.nextEpisodeDate != null && chosen.nextEpisodeDate != null && jp.nextEpisodeNumber === chosen.nextEpisodeNumber) {
                    const jpMs = new Date(jp.nextEpisodeDate).getTime()
                    const chosenMs = new Date(chosen.nextEpisodeDate).getTime()
                    if (!isNaN(jpMs) && !isNaN(chosenMs)) {
                        return { episode: anilistEpisodeNumber, seconds: rawSeconds + Math.round((chosenMs - jpMs) / 1000) }
                    }
                }
            }

            return null
        }

        const nowSeconds = Math.floor(Date.now() / 1000)
        for (const episode of (e.upcomingEpisodes && e.upcomingEpisodes.episodes) || []) {
            if (!episode) continue
            try {
                const result = resolveNextEpisodeInfo(episode.mediaId, episode.episodeNumber, episode.airingAt, true)
                if (result != null) {
                    if (result.episode !== episode.episodeNumber) episode.episodeMetadata = undefined
                    episode.episodeNumber = result.episode
                    episode.airingAt = result.seconds
                    episode.timeUntilAiring = result.seconds - nowSeconds
                    recordRecentAirTime(episode.mediaId, result.episode, result.seconds)
                }
            } catch (err) {
                // keep this episode's original AniList-derived time
            }
        }
        if (recentAirTimesChanged) $storage.set(RECENT_AIR_KEY, recentAirTimes)
        e.next()
    })

    $app.onAnimeLibraryStreamCollection((e) => {
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const SUPPRESS_CONTINUE_WATCHING_KEY = "livechart.suppressContinueWatching"

        const suppressEnabled = $storage.get<boolean>(SUPPRESS_CONTINUE_WATCHING_KEY) !== false

        const list = e.streamCollection && e.streamCollection.continueWatchingList
        if (suppressEnabled && list && list.length) {
            const recentAirTimes = $storage.get<Record<string, number>>(RECENT_AIR_KEY) || {}
            const nowSeconds = Math.floor(Date.now() / 1000)

            e.streamCollection!.continueWatchingList = list.filter((episode) => {
                if (!episode || episode.isDownloaded) return true
                const mediaId = episode.baseAnime && episode.baseAnime.id
                if (!mediaId) return true

                const correctedAt = recentAirTimes[`${mediaId}-${episode.episodeNumber}`]
                if (correctedAt === undefined) return true

                return nowSeconds >= correctedAt
            })
        }

        e.next()
    })

    $ui.register((ctx) => {
        const GLOBAL_MODE_KEY = "livechart.globalMode"
        const GLOBAL_DUB_ENABLED_KEY = "livechart.globalDubEnabled"
        const GLOBAL_DUB_LANG_KEY = "livechart.globalDubLanguage"
        const MAPPING_KEY = "livechart.mapping"
        const SCHEDULES_KEY = "livechart.schedules"
        const OVERRIDE_KEY = "livechart.override"
        const OVERRIDE_TITLES_KEY = "livechart.overrideTitles"
        const RECENT_AIR_KEY = "livechart.recentAirTimes"
        const SUPPRESS_CONTINUE_WATCHING_KEY = "livechart.suppressContinueWatching"

        const MAPPING_TTL_HIT = 30 * 24 * 60 * 60 * 1000
        const MAPPING_TTL_MISS = 3 * 24 * 60 * 60 * 1000
        const SCHEDULES_TTL = 20 * 60 * 1000
        const WARM_TICK_MS = 1500
        const WARM_BATCH_SIZE = 10
        const WARM_QUEUE_REBUILD_MS = 10 * 60 * 1000
        const WARM_REFRESH_THROTTLE_MS = 5000
        const DEFAULT_OVERRIDE_VALUE = "__use_global_default__"
        const ANILIST_ONLY_VALUE = "__anilist_only__"

        const DUB_LANGUAGE_OPTIONS = [
            { label: "English", value: "en" },
            { label: "Spanish (Latin America)", value: "es-419" },
            { label: "Spanish (Spain)", value: "es-es" },
            { label: "Portuguese (Brazil)", value: "pt-br" },
            { label: "French", value: "fr" },
            { label: "German", value: "de" },
            { label: "Italian", value: "it" },
            { label: "Polish", value: "pl" },
            { label: "Russian", value: "ru" },
            { label: "Arabic", value: "ar" },
            { label: "Hindi", value: "hi" },
            { label: "Tamil", value: "ta" },
            { label: "Telugu", value: "te" },
        ]

        const LC_ENDPOINT = "https://www.livechart.me/graphql"

        const LC_HEADERS: Record<string, string> = {
            "Content-Type": "application/json",
            "Accept": "multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json",
            "Connection": "Keep-Alive",
            "User-Agent": "me.livechart.android/7.7.2 (Linux; Android 16 SDK 36; Google Pixel 8 Pro)",
        }

        const LC_ANILIST_LOOKUP_QUERY = `query($anilistId: BigInt!) {
            anime(anilistId_in: [$anilistId], first: 1) {
                nodes { databaseId }
            }
        }`

        // No titles here: that keeps 10 anime x 30 schedules under LiveChart's 10k query complexity limit.
        const LC_SCHEDULE_TIMES_QUERY = `query($anilistIds: [BigInt!], $first: Int) {
            anime(anilistId_in: $anilistIds, first: $first) {
                nodes {
                    databaseId
                    anilistUrl
                    releaseSchedules(first: 30) {
                        nodes {
                            databaseId
                            network { name }
                            tracks { languageCode category }
                            releaseState { nextRelease { date numberRange { minNumber } } }
                        }
                    }
                }
            }
        }`

        const LC_VERIFY_QUERY = `query($id: ID!) {
            singleAnime(id: $id) { anilistUrl }
        }`

        const LC_SCHEDULES_QUERY = `query($id: ID!) {
            singleAnime(id: $id) {
                releaseSchedules(first: 30) {
                    nodes {
                        databaseId
                        title
                        shortTitle
                        network { name }
                        tracks { languageCode shortLabel category }
                        releaseState {
                            releaseStatus
                            nextRelease { date numberRange { minNumber label } }
                        }
                    }
                }
            }
        }`

        function readMapping(): Record<string, { id: string | null; checkedAt: number; manual?: boolean }> {
            return $storage.get<Record<string, { id: string | null; checkedAt: number; manual?: boolean }>>(MAPPING_KEY) || {}
        }

        function writeMapping(m: Record<string, { id: string | null; checkedAt: number; manual?: boolean }>) {
            $storage.set(MAPPING_KEY, m)
        }

        function setManualMapping(mediaId: number, lcId: string) {
            const mapping = readMapping()
            mapping[String(mediaId)] = { id: lcId, checkedAt: Date.now(), manual: true }
            writeMapping(mapping)
        }

        // detailed: schedules carry titles (needed for tray labels); the batch warm-up fetch omits them.
        function readSchedulesCache(): Record<string, { fetchedAt: number; schedules: LcSchedule[]; detailed?: boolean }> {
            return $storage.get<Record<string, { fetchedAt: number; schedules: LcSchedule[]; detailed?: boolean }>>(SCHEDULES_KEY) || {}
        }

        function writeSchedulesCache(c: Record<string, { fetchedAt: number; schedules: LcSchedule[]; detailed?: boolean }>) {
            $storage.set(SCHEDULES_KEY, c)
        }

        function getOverrides(): Record<string, string> {
            return $storage.get<Record<string, string>>(OVERRIDE_KEY) || {}
        }

        function getOverrideTitles(): Record<string, string> {
            return $storage.get<Record<string, string>>(OVERRIDE_TITLES_KEY) || {}
        }

        function setOverrideTitle(mediaId: number, title: string) {
            if (!title) return
            const titles = getOverrideTitles()
            if (titles[String(mediaId)] === title) return
            titles[String(mediaId)] = title
            $storage.set(OVERRIDE_TITLES_KEY, titles)
        }

        function removeOverrideTitle(mediaId: number) {
            const titles = getOverrideTitles()
            if (titles[String(mediaId)] == null) return
            delete titles[String(mediaId)]
            $storage.set(OVERRIDE_TITLES_KEY, titles)
        }

        function extractAnilistId(url: string): number | null {
            const m = /anilist\.co\/anime\/(\d+)/.exec(url)
            return m ? parseInt(m[1], 10) : null
        }

        function parseSchedules(nodes: any[]): LcSchedule[] {
            return (nodes || []).map((n: any): LcSchedule => ({
                databaseId: String(n.databaseId),
                title: n.title || n.shortTitle || "Schedule",
                shortTitle: n.shortTitle || n.title || "Schedule",
                isJapan: !n.network,
                networkName: (n.network && n.network.name) || null,
                tracks: Array.isArray(n.tracks) ? n.tracks.map((t: any): LcTrack => ({
                    languageCode: t.languageCode || "",
                    shortLabel: t.shortLabel || "",
                    category: t.category || "",
                })) : [],
                releaseStatus: (n.releaseState && n.releaseState.releaseStatus) || null,
                nextEpisodeNumber: (n.releaseState && n.releaseState.nextRelease && n.releaseState.nextRelease.numberRange && n.releaseState.nextRelease.numberRange.minNumber) ?? null,
                nextEpisodeDate: (n.releaseState && n.releaseState.nextRelease && n.releaseState.nextRelease.date) || null,
            }))
        }

        function pickSchedule(mediaId: number, schedules: LcSchedule[], info?: { dubFallback?: boolean }): LcSchedule | null {
            if (!schedules.length) return null

            const overrideId = getOverrides()[String(mediaId)]
            if (overrideId === ANILIST_ONLY_VALUE) return null
            if (overrideId) {
                const chosen = schedules.find(s => s.databaseId === overrideId)
                if (chosen) return chosen
            }

            const jp = schedules.find(s => s.isJapan) || null
            if (globalModeState.get() === "japan") return jp || schedules[0]

            const nonJp = schedules.filter(s => !s.isJapan)
            const dubEnabled = dubEnabledState.get()
            const dubLanguage = globalDubLangRef.current
            if (dubEnabled && dubLanguage) {
                const dub = nonJp.find(s => s.tracks.some(t => t.category === "AURAL" && t.languageCode === dubLanguage) && s.nextEpisodeDate != null && s.nextEpisodeNumber != null)
                if (dub) return dub
                if (info) info.dubFallback = true
            }
            const subCandidates = nonJp.filter(s => s.tracks.some(t => t.category === "TEXTUAL"))
            // LiveChart's releaseSchedules aren't returned in any meaningful
            // order, so blindly taking the first "sub" match is arbitrary and
            // can land on a regional pickup (e.g. Muse Asia, BiliBili) with
            // different timing than the actual major simulcast platform -
            // prefer well-known global platforms deterministically instead.
            const preferredNetworks = ["Crunchyroll", "Netflix", "HIDIVE", "Disney+", "Funimation"]
            const sub = preferredNetworks.map(n => subCandidates.find(s => s.networkName === n)).find(s => s) || subCandidates[0]
            return sub || nonJp[0] || jp || schedules[0]
        }

        function scheduleLabel(s: LcSchedule): string {
            if (s.isJapan) return "Japan Broadcast"
            const parts: string[] = []
            if (s.networkName) parts.push(s.networkName)
            let base = s.shortTitle || s.title || "Schedule"
            const qualifier = /\(([^)]+)\)/.exec(s.title)
            if (qualifier && !base.includes(qualifier[1])) base += ` (${qualifier[1]})`
            parts.push(base)

            const dubTracks = s.tracks.filter(t => t.category === "AURAL" && t.languageCode !== "ja")
            if (dubTracks.length === 1) parts.push(`(${dubTracks[0].languageCode.toUpperCase()})`)

            return parts.join(" - ")
        }

        function formatDateUTC(d: Date): string {
            const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
            const hh = String(d.getUTCHours()).padStart(2, "0")
            const mm = String(d.getUTCMinutes()).padStart(2, "0")
            return `${months[d.getUTCMonth()]} ${d.getUTCDate()} ${hh}:${mm} UTC`
        }

        function scheduleStatusText(s: LcSchedule): string {
            if (s.nextEpisodeDate == null || s.nextEpisodeNumber == null) {
                return s.releaseStatus === "RELEASE_FINISHED" ? "Finished" : "No upcoming episode data"
            }
            const d = new Date(s.nextEpisodeDate)
            if (isNaN(d.getTime())) return "No upcoming episode data"
            return `EP${s.nextEpisodeNumber} · ${formatDateUTC(d)}`
        }

        async function lcQuery<T = any>(query: string, variables?: Record<string, any>): Promise<T> {
            const res = await ctx.fetch(LC_ENDPOINT, {
                method: "POST",
                headers: LC_HEADERS,
                body: JSON.stringify({ query, variables }),
            })
            if (!res.ok) throw new Error(`LiveChart request failed (${res.status})`)
            const body = res.json<{ data?: T; errors?: { message: string }[] }>()
            if (body.errors && body.errors.length) throw new Error(body.errors[0].message || "LiveChart GraphQL error")
            if (!body.data) throw new Error("LiveChart: empty response")
            return body.data
        }

        async function discoverLcAnimeId(mediaId: number, forceRefresh: boolean): Promise<string | null> {
            const mapping = readMapping()
            const key = String(mediaId)
            const cached = mapping[key]
            const now = Date.now()
            if (cached && cached.manual) return cached.id
            if (!forceRefresh && cached && now - cached.checkedAt < (cached.id ? MAPPING_TTL_HIT : MAPPING_TTL_MISS)) return cached.id

            const data = await lcQuery<{ anime?: { nodes?: { databaseId: string }[] } }>(LC_ANILIST_LOOKUP_QUERY, { anilistId: mediaId })
            const node = data.anime && data.anime.nodes && data.anime.nodes[0]
            const found = node ? String(node.databaseId) : null
            mapping[key] = { id: found, checkedAt: now }
            writeMapping(mapping)
            return found
        }

        async function refreshLcSchedules(lcId: string, forceRefresh: boolean, requireDetails: boolean = false): Promise<LcSchedule[]> {
            const cacheAll = readSchedulesCache()
            const cached = cacheAll[lcId]
            const now = Date.now()
            if (!forceRefresh && cached && now - cached.fetchedAt < SCHEDULES_TTL && (!requireDetails || cached.detailed)) return cached.schedules

            try {
                const data = await lcQuery<{ singleAnime?: { releaseSchedules?: { nodes?: any[] } } }>(LC_SCHEDULES_QUERY, { id: lcId })
                const nodes = (data.singleAnime && data.singleAnime.releaseSchedules && data.singleAnime.releaseSchedules.nodes) || []
                const schedules = parseSchedules(nodes)
                cacheAll[lcId] = { fetchedAt: now, schedules, detailed: true }
                writeSchedulesCache(cacheAll)
                return schedules
            } catch (err) {
                if (cached) return cached.schedules
                return []
            }
        }

        // Fetches LiveChart IDs and schedules for up to WARM_BATCH_SIZE anime in a single request.
        async function refreshSchedulesBatch(mediaIds: number[]) {
            const mapping = readMapping()
            const cacheAll = readSchedulesCache()
            const overrides = getOverrides()
            const now = Date.now()
            const toFetch: number[] = []
            for (const mediaId of mediaIds) {
                if (overrides[String(mediaId)] === ANILIST_ONLY_VALUE) continue
                const entry = mapping[String(mediaId)]
                if (entry && entry.manual) {
                    // The batch lookup is by AniList ID, so it would resolve the auto-detected entry instead of the pinned one.
                    if (entry.id) await refreshLcSchedules(entry.id, false)
                    continue
                }
                if (entry && !entry.id && now - entry.checkedAt < MAPPING_TTL_MISS) continue
                const cached = entry && entry.id ? cacheAll[entry.id] : null
                if (cached && now - cached.fetchedAt < SCHEDULES_TTL) continue
                toFetch.push(mediaId)
            }
            if (!toFetch.length) return

            const data = await lcQuery<{ anime?: { nodes?: { databaseId: string; anilistUrl?: string; releaseSchedules?: { nodes?: any[] } }[] } }>(
                LC_SCHEDULE_TIMES_QUERY,
                { anilistIds: toFetch, first: toFetch.length },
            )
            const nodeByMediaId: Record<number, { databaseId: string; releaseSchedules?: { nodes?: any[] } }> = {}
            for (const node of (data.anime && data.anime.nodes) || []) {
                const mediaId = node.anilistUrl ? extractAnilistId(node.anilistUrl) : null
                if (mediaId != null) nodeByMediaId[mediaId] = node
            }

            // Re-read: refreshLcSchedules above writes the same blobs.
            const freshMapping = readMapping()
            const freshCache = readSchedulesCache()
            for (const mediaId of toFetch) {
                const node = nodeByMediaId[mediaId]
                if (!node) {
                    freshMapping[String(mediaId)] = { id: null, checkedAt: now }
                    continue
                }
                const lcId = String(node.databaseId)
                freshMapping[String(mediaId)] = { id: lcId, checkedAt: now }
                freshCache[lcId] = { fetchedAt: now, schedules: parseSchedules((node.releaseSchedules && node.releaseSchedules.nodes) || []) }
            }
            writeMapping(freshMapping)
            writeSchedulesCache(freshCache)
        }

        function safeAnimeTitle(anime: $app.AL_BaseAnime | null | undefined): string {
            if (anime && anime.title && anime.title.userPreferred) return anime.title.userPreferred
            return ""
        }

        let cancelPendingCollectionRefresh: (() => void) | null = null

        function refreshSchedule(includeUpcomingEpisodes: boolean = true) {
            ctx.anime.clearScheduleCache()
            $app.invalidateClientQuery([
                "ANIME-COLLECTION-get-anime-collection-schedule",
                "ANIME-COLLECTION-get-library-collection",
                "ANIME-ENTRIES-get-anime-entry",
                "ANIME-ENTRIES-get-upcoming-episodes",
            ])
            if (!includeUpcomingEpisodes) return

            if (cancelPendingCollectionRefresh) cancelPendingCollectionRefresh()
            cancelPendingCollectionRefresh = ctx.setTimeout(() => {
                cancelPendingCollectionRefresh = null
                $anilist.refreshAnimeCollection()
            }, 1200)
        }

        const tray = ctx.newTray({
            iconUrl: "https://raw.githubusercontent.com/Kaktusmann/seanime-extension/refs/heads/main/src/livechart-schedule/icon.ico",
            withContent: true,
            width: "320px",
        })

        const currentMediaTitle = ctx.state<string>("")
        const currentSchedules = ctx.state<LcSchedule[]>([])
        const scheduleOptions = ctx.state<{ label: string; value: string }[]>([])
        const loadError = ctx.state<string>("")
        const effectiveInfo = ctx.state<string>("")
        const loading = ctx.state<boolean>(false)
        const warmProgress = ctx.state<{ done: number; total: number }>({ done: 0, total: 0 })
        const warmError = ctx.state<string>("")
        const activeMediaId = ctx.state<number>(0)
        const overridesModalOpen = ctx.state<boolean>(false)
        const globalModeState = ctx.state<string>($storage.get<string>(GLOBAL_MODE_KEY) || "japan")
        const dubEnabledState = ctx.state<boolean>($storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true)
        const globalModeRef = ctx.fieldRef<string>($storage.get<string>(GLOBAL_MODE_KEY) || "japan")
        const globalDubRef = ctx.fieldRef<boolean>($storage.get<boolean>(GLOBAL_DUB_ENABLED_KEY) === true)
        const globalDubLangRef = ctx.fieldRef<string>($storage.get<string>(GLOBAL_DUB_LANG_KEY) || DUB_LANGUAGE_OPTIONS[0].value)
        // The hooks read the language from storage, which is otherwise only written when the
        // select changes, so a never-touched default ("en") showed in the tray but was ignored.
        if (!$storage.get<string>(GLOBAL_DUB_LANG_KEY)) $storage.set(GLOBAL_DUB_LANG_KEY, globalDubLangRef.current)
        const mediaIdRef = ctx.fieldRef<string>("")
        const overrideRef = ctx.fieldRef<string>(DEFAULT_OVERRIDE_VALUE)
        const suppressContinueWatchingRef = ctx.fieldRef<boolean>($storage.get<boolean>(SUPPRESS_CONTINUE_WATCHING_KEY) !== false)

        function updateEffectiveInfo(mediaId: number, schedules: LcSchedule[]) {
            const info: { dubFallback?: boolean } = {}
            const chosen = pickSchedule(mediaId, schedules, info)
            if (!chosen) {
                effectiveInfo.set(getOverrides()[String(mediaId)] === ANILIST_ONLY_VALUE ? "AniList schedule (LiveChart ignored)" : "No data available")
                return
            }
            const fallbackNote = info.dubFallback ? " · ⚠️ preferred dub not found, showing sub" : ""
            effectiveInfo.set(`${scheduleLabel(chosen)} · ${scheduleStatusText(chosen)}${fallbackNote}`)
        }

        function getOverrideEntries(): { mediaId: number; title: string }[] {
            const overrides = getOverrides()
            const mapping = readMapping()
            const titles = getOverrideTitles()
            const idSet: Record<string, true> = {}
            Object.keys(overrides).forEach(k => { if (overrides[k]) idSet[k] = true })
            Object.keys(mapping).forEach(k => { if (mapping[k] && mapping[k].manual === true) idSet[k] = true })

            const entries: { mediaId: number; title: string }[] = []
            Object.keys(idSet).forEach(key => {
                entries.push({ mediaId: Number(key), title: titles[key] || key })
            })
            entries.sort((a, b) => a.title < b.title ? -1 : a.title > b.title ? 1 : 0)
            return entries
        }

        function clearOverrideData(mediaId: number): boolean {
            const overrides = getOverrides()
            const mapping = readMapping()
            let changed = false
            if (overrides[String(mediaId)] != null) {
                delete overrides[String(mediaId)]
                $storage.set(OVERRIDE_KEY, overrides)
                changed = true
            }
            if (mapping[String(mediaId)] && mapping[String(mediaId)].manual) {
                delete mapping[String(mediaId)]
                writeMapping(mapping)
                changed = true
            }
            if (changed) removeOverrideTitle(mediaId)
            return changed
        }

        function resetActiveFieldsIfCleared(mediaId: number) {
            if (activeMediaId.get() !== mediaId) return
            const stillHasOverride = getOverrides()[String(mediaId)] != null
            const mapping = readMapping()[String(mediaId)]
            if (stillHasOverride || (mapping && mapping.manual)) return
            overrideRef.setValue(DEFAULT_OVERRIDE_VALUE)
            mediaIdRef.setValue("")
            updateEffectiveInfo(mediaId, currentSchedules.get())
        }

        function removeOverride(mediaId: number) {
            if (!clearOverrideData(mediaId)) return
            refreshSchedule()
            resetActiveFieldsIfCleared(mediaId)
            ctx.toast.success("Override removed")
        }

        async function applySchedules(mediaId: number, lcId: string, forceRefresh: boolean) {
            const schedules = await refreshLcSchedules(lcId, forceRefresh, true)
            if (!schedules.length) {
                scheduleOptions.set([])
                currentSchedules.set([])
                effectiveInfo.set("")
                loadError.set("LiveChart has no release schedules for this anime")
                return
            }
            currentSchedules.set(schedules)
            scheduleOptions.set(schedules.map(s => ({ label: scheduleLabel(s), value: s.databaseId })))
            overrideRef.setValue(getOverrides()[String(mediaId)] || DEFAULT_OVERRIDE_VALUE)
            updateEffectiveInfo(mediaId, schedules)
            refreshSchedule()
        }

        async function loadAnimeSchedules(mediaId: number, forceRefresh: boolean) {
            loadError.set("")
            loading.set(true)
            try {
                const lcId = await discoverLcAnimeId(mediaId, forceRefresh)
                if (!lcId) {
                    scheduleOptions.set([])
                    currentSchedules.set([])
                    effectiveInfo.set("")
                    loadError.set("No LiveChart entry found for this anime")
                    return
                }
                await applySchedules(mediaId, lcId, forceRefresh)
            } catch (err: any) {
                scheduleOptions.set([])
                currentSchedules.set([])
                effectiveInfo.set("")
                loadError.set("Failed to load LiveChart data: " + (err && err.message ? err.message : String(err)))
            } finally {
                loading.set(false)
            }
        }


        // Manual pins skip discoverLcAnimeId's own anilistUrl cross-check
        // entirely (that's the whole point - it's for cases auto-search
        // can't resolve), so this is the one path where a typo or mixed-up
        // ID (e.g. a franchise's main show vs. its companion "Break Time"
        // short, which have near-identical titles and easily-confused
        // LiveChart pages) would otherwise stick permanently and silently.
        // Warn - without blocking, since LiveChart doesn't always expose
        // anilistUrl - if the entered ID doesn't link back to this anime.
        async function verifyLcIdMatches(mediaId: number, lcId: string) {
            try {
                const data = await lcQuery<{ singleAnime?: { anilistUrl?: string } }>(LC_VERIFY_QUERY, { id: lcId })
                const url = data.singleAnime && data.singleAnime.anilistUrl
                const linkedId = url ? extractAnilistId(url) : null
                if (linkedId != null && linkedId !== mediaId) {
                    ctx.toast.error(`Heads up: LiveChart ID ${lcId} is linked to a different AniList entry (id ${linkedId}), not this anime. Double-check the ID - companion/short series (e.g. "Break Time" specials) often have their own separate LiveChart page.`)
                }
            } catch (err) {
                // Can't verify (LiveChart unreachable, or no anilistUrl on their
                // end) - let the user's entry stand rather than blocking on it.
            }
        }

        async function loadAnimeSchedulesForLcId(mediaId: number, lcId: string, forceRefresh: boolean) {
            loadError.set("")
            loading.set(true)
            try {
                await verifyLcIdMatches(mediaId, lcId)
                setManualMapping(mediaId, lcId)
                setOverrideTitle(mediaId, currentMediaTitle.get())
                await applySchedules(mediaId, lcId, forceRefresh)
            } catch (err: any) {
                scheduleOptions.set([])
                currentSchedules.set([])
                effectiveInfo.set("")
                loadError.set("Failed to load LiveChart data: " + (err && err.message ? err.message : String(err)))
            } finally {
                loading.set(false)
            }
        }

        function loadMediaIntoForm(id: number, title: string) {
            currentMediaTitle.set(title)
            if (id) {
                activeMediaId.set(id)
                const entry = readMapping()[String(id)]
                mediaIdRef.setValue(entry && entry.manual && entry.id ? entry.id : "")
                if (title && (getOverrides()[String(id)] || (entry && entry.manual))) {
                    setOverrideTitle(id, title)
                }
                loadAnimeSchedules(id, false)
            }
        }

        globalModeRef.onValueChange((v) => {
            globalModeState.set(v)
            const id = activeMediaId.get()
            if (id) updateEffectiveInfo(id, currentSchedules.get())
            ctx.toast.success(`Global schedule preference set to ${v === "japan" ? "Japan Broadcast" : "Simulcast"}`)
            ctx.setTimeout(() => {
                $storage.set(GLOBAL_MODE_KEY, v)
                refreshSchedule()
            }, 0)
        })

        globalDubRef.onValueChange((v) => {
            dubEnabledState.set(v)
            const id = activeMediaId.get()
            if (id) updateEffectiveInfo(id, currentSchedules.get())
            ctx.toast.success(v ? "Preferred dub language enabled" : "Preferred dub language disabled")
            ctx.setTimeout(() => {
                $storage.set(GLOBAL_DUB_ENABLED_KEY, v)
                refreshSchedule()
            }, 0)
        })

        globalDubLangRef.onValueChange((v) => {
            const id = activeMediaId.get()
            if (id) updateEffectiveInfo(id, currentSchedules.get())
            const label = DUB_LANGUAGE_OPTIONS.find(o => o.value === v)
            ctx.toast.success(`Preferred dub language set to ${label ? label.label : v}`)
            ctx.setTimeout(() => {
                $storage.set(GLOBAL_DUB_LANG_KEY, v)
                refreshSchedule()
            }, 0)
        })

        suppressContinueWatchingRef.onValueChange((v) => {
            ctx.toast.success(v ? "Continue Watching will wait for the real release" : "Continue Watching suppression disabled")
            ctx.setTimeout(() => {
                $storage.set(SUPPRESS_CONTINUE_WATCHING_KEY, v)
                refreshSchedule()
            }, 0)
        })

        overrideRef.onValueChange((v) => {
            const id = activeMediaId.get()
            if (!id) {
                ctx.toast.error("Open the anime's page first to pick which anime this applies to.")
                return
            }
            if (!v) overrideRef.setValue(DEFAULT_OVERRIDE_VALUE)
            const isDefault = !v || v === DEFAULT_OVERRIDE_VALUE
            const overrides = getOverrides()
            if (isDefault) delete overrides[String(id)]
            else overrides[String(id)] = v
            $storage.set(OVERRIDE_KEY, overrides)
            if (!isDefault) setOverrideTitle(id, currentMediaTitle.get())
            refreshSchedule()
            updateEffectiveInfo(id, currentSchedules.get())
            ctx.toast.success(isDefault ? "Reverted to global default" : "Schedule override saved")
        })

        ctx.registerEventHandler("load-lc-for-id", () => {
            const id = activeMediaId.get()
            if (!id) {
                ctx.toast.error("Open the anime's page first to pick which anime this applies to.")
                return
            }
            const lcId = (mediaIdRef.current || "").trim()
            if (lcId) {
                loadAnimeSchedulesForLcId(id, lcId, false)
            } else {
                const mapping = readMapping()
                if (mapping[String(id)]) {
                    delete mapping[String(id)]
                    writeMapping(mapping)
                }
                loadAnimeSchedules(id, false)
            }
        })

        ctx.registerEventHandler("refresh-lc-lookup", () => {
            const id = activeMediaId.get()
            if (!id) {
                ctx.toast.error("Open the anime's page first to pick which anime this applies to.")
                return
            }
            loadAnimeSchedules(id, true)
        })

        ctx.registerEventHandler("clear-lc-cache", () => {
            $storage.remove(MAPPING_KEY)
            $storage.remove(SCHEDULES_KEY)
            $storage.remove(RECENT_AIR_KEY)
            refreshSchedule()
            ctx.toast.success("Cleared LiveChart cache")
            const id = activeMediaId.get()
            if (id) loadAnimeSchedules(id, true)
        })

        ctx.registerEventHandler("cleanup-stale-overrides", () => {
            const entries = getOverrideEntries()
            let removed = 0
            for (const entry of entries) {
                let stillAiring = false
                try {
                    const anime = $anilist.getAnime(entry.mediaId)
                    // anime.status crosses the Go/JS boundary as a wrapped value, not a
                    // plain string primitive, so a strict === against a literal never matches.
                    stillAiring = !!anime && String(anime.status || "") === "RELEASING"
                } catch (err) {
                }
                if (stillAiring) continue
                if (clearOverrideData(entry.mediaId)) removed++
            }

            if (removed > 0) {
                refreshSchedule()
                if (activeMediaId.get()) resetActiveFieldsIfCleared(activeMediaId.get())
            }
            ctx.toast.success(removed > 0 ? `Removed ${removed} override(s) for shows no longer airing` : "No stale overrides found")
        })

        ctx.screen.loadCurrent()
        ctx.screen.onNavigate((e) => {
            if (e.pathname === "/entry" && !!e.searchParams.id) {
                const id = parseInt(e.searchParams.id)
                let title = ""
                try {
                    title = safeAnimeTitle($anilist.getAnime(id))
                } catch (err) {
                }
                loadMediaIntoForm(id, title)
            } else {
                activeMediaId.set(0)
                mediaIdRef.setValue("")
                currentMediaTitle.set("")
                currentSchedules.set([])
                scheduleOptions.set([])
                loadError.set("")
                effectiveInfo.set("")
            }
        })

        tray.render(() => {
            const items: any[] = [
                tray.text("LiveChart Schedule", { style: { fontWeight: "600", fontSize: "16px" } }),

                tray.text("Global preference", { style: { fontWeight: "600" } }),
                tray.select({
                    label: "",
                    options: [
                        { label: "Japan Broadcast", value: "japan" },
                        { label: "Simulcast", value: "simulcast" },
                    ],
                    fieldRef: globalModeRef,
                }),
                tray.text(
                    "Simulcast picks the subbed release automatically.",
                    { style: { fontSize: "11px", opacity: "0.7" } },
                ),
            ]

            // Wrapped in a stack that always occupies this same position/type in
            // the tree, even when empty (Japan Broadcast mode) - Seanime's
            // component diffing matches same-type components by tree position
            // when nothing else disambiguates them, and conditionally
            // pushing/omitting the "Prefer dub" switch directly into the outer
            // items array let it get matched against whatever unrelated switch
            // (e.g. "Hide unreleased episodes...") next occupied its old slot,
            // inheriting that switch's checked state instead of its own.
            items.push(tray.stack({
                gap: 2,
                items: globalModeState.get() === "simulcast" ? [
                    tray.switch({
                        label: "Prefer dub",
                        side: "left",
                        fieldRef: globalDubRef,
                    }),
                    ...(dubEnabledState.get() ? [
                        tray.select({ label: "", options: DUB_LANGUAGE_OPTIONS, fieldRef: globalDubLangRef }),
                        tray.text(
                            "Falls back to the subbed simulcast if this dub isn't listed for an anime, flagged with ⚠️ in the schedule.",
                            { style: { fontSize: "11px", opacity: "0.7" } },
                        ),
                    ] : []),
                ] : [],
            }))

            items.push(
                tray.switch({
                    label: "Hide unreleased episodes from Continue Watching",
                    side: "left",
                    fieldRef: suppressContinueWatchingRef,
                }),
                tray.modal({
                    trigger: tray.button({ label: "Manage overrides", size: "xs", intent: "gray-subtle" }),
                    title: "Per-anime overrides",
                    open: overridesModalOpen.get(),
                    onOpenChange: ctx.eventHandler("overrides-modal-open-change", (e: any) => overridesModalOpen.set(!!e.open)),
                    items: (() => {
                        const entries = getOverrideEntries()
                        if (!entries.length) {
                            return [tray.text("No overrides saved", { style: { fontSize: "12px", opacity: "0.7" } })]
                        }
                        return [
                            tray.flex({
                                style: { justifyContent: "space-between", alignItems: "center" },
                                items: [
                                    tray.text(`${entries.length} override(s)`, { style: { fontSize: "12px", opacity: "0.7" } }),
                                    tray.button({ label: "Remove finished shows", size: "xs", intent: "gray-subtle", onClick: "cleanup-stale-overrides" }),
                                ],
                            }),
                            ...entries.map(entry => tray.flex({
                                gap: 2,
                                items: [
                                    tray.text(entry.title, { style: { fontSize: "12px", flex: "1" } }),
                                    tray.button({
                                        label: "Remove",
                                        size: "xs",
                                        intent: "alert-subtle",
                                        onClick: ctx.eventHandler(`remove-override-${entry.mediaId}`, () => removeOverride(entry.mediaId)),
                                    }),
                                ],
                            })),
                        ]
                    })(),
                }),
            )

            const progress = warmProgress.get()
            if (progress.total > 0 && progress.done < progress.total) {
                items.push(tray.text(
                    `Caching schedules in the background: ${progress.done}/${progress.total}`,
                    { style: { fontSize: "11px", opacity: "0.7" } },
                ))
            }
            const wErr = warmError.get()
            if (wErr) {
                items.push(tray.text(wErr, { style: { fontSize: "11px", opacity: "0.7" } }))
            }

            if (!activeMediaId.get()) {
                items.push(tray.text(
                    "Open an anime page to configure a per-anime override",
                    { style: { fontSize: "12px", opacity: "0.7", marginTop: "8px" } },
                ))
            } else {
                items.push(
                    tray.text("Per-anime override", { style: { fontWeight: "600", marginTop: "8px" } }),
                    tray.text(`Viewing: ${currentMediaTitle.get()}`, { style: { fontSize: "12px", opacity: "0.7" } }),
                    tray.input({ placeholder: "LiveChart ID (leave blank to auto-detect)", fieldRef: mediaIdRef }),
                )

                const err = loadError.get()
                const options = scheduleOptions.get()
                if (loading.get()) {
                    items.push(tray.text("Loading LiveChart schedules…", { style: { fontSize: "12px", opacity: "0.7" } }))
                } else if (err) {
                    items.push(tray.text(err, { style: { fontSize: "12px", opacity: "0.7" } }))
                } else if (!options.length) {
                    items.push(tray.text("Open an anime page to fetch its schedules", { style: { fontSize: "12px", opacity: "0.7" } }))
                } else {
                    items.push(tray.select({
                        label: "",
                        placeholder: "Use global default",
                        options: [{ label: "Use global default", value: DEFAULT_OVERRIDE_VALUE }, { label: "AniList schedule (exclude from LiveChart)", value: ANILIST_ONLY_VALUE }, ...options],
                        fieldRef: overrideRef,
                    }))
                    items.push(tray.text(`Now using: ${effectiveInfo.get()}`, { style: { fontSize: "11px", opacity: "0.7" } }))
                }

                items.push(
                    tray.flex({
                        gap: 2,
                        items: [
                            tray.button({ label: "Load", size: "xs", intent: "primary", onClick: "load-lc-for-id" }),
                            tray.button({ label: "Refresh", size: "xs", intent: "gray-subtle", onClick: "refresh-lc-lookup" }),
                            tray.button({ label: "Clear cached matches", size: "xs", intent: "alert-subtle", onClick: "clear-lc-cache" }),
                        ],
                    }),
                )
            }

            return tray.stack({ gap: 3, items })
        })

        let warmQueue: number[] = []
        let warmQueueTotal = 0
        let warmQueueBuiltAt = 0
        let lastWarmRefreshAt = 0
        // ctx.setInterval doesn't wait for warmNext()'s promise to settle
        // before the next tick fires, and a LiveChart fetch can easily take
        // longer than WARM_TICK_MS - without this guard, two overlapping
        // calls processing two different batches each do their own
        // read-modify-write of the shared mapping/schedules storage blobs,
        // and whichever writes back last silently clobbers the other's
        // update with its own (now-stale) snapshot. Serializing ticks makes
        // each refreshSchedulesBatch read-modify-write cycle atomic with
        // respect to the others.
        let warmInProgress = false

        async function warmNext() {
            if (warmInProgress) return
            warmInProgress = true
            try {
                await warmNextStep()
            } finally {
                warmInProgress = false
            }
        }

        async function warmNextStep() {
            const now = Date.now()
            if (warmQueue.length === 0 && now - warmQueueBuiltAt > WARM_QUEUE_REBUILD_MS) {
                try {
                    const collection = $anilist.getAnimeCollection(false)
                    const lists = collection && collection.MediaListCollection && collection.MediaListCollection.lists
                    const ids: number[] = []
                    if (lists) {
                        for (const list of lists) {
                            if (!list || !list.entries) continue
                            const listStatus = list.status ? String(list.status) : ""
                            const listInScope = listStatus === "CURRENT" || listStatus === "PLANNING"
                            for (const entry of list.entries) {
                                const media = entry && entry.media
                                const entryStatus = entry && entry.status ? String(entry.status) : ""
                                const inScope = entryStatus ? (entryStatus === "CURRENT" || entryStatus === "PLANNING") : listInScope
                                const mediaStatus = media && media.status ? String(media.status) : ""
                                const isAiring = mediaStatus === "RELEASING"
                                if (media && inScope && isAiring) ids.push(media.id)
                            }
                        }
                    }
                    warmQueue = ids
                    warmQueueTotal = ids.length
                    warmQueueBuiltAt = now
                    warmProgress.set({ done: 0, total: warmQueueTotal })
                    warmError.set(lists ? (ids.length === 0 ? "No currently airing anime in your Watching/Planning lists" : "") : "Could not read your AniList collection yet")
                } catch (err: any) {
                    warmQueueBuiltAt = now
                    warmError.set("Failed to read AniList collection: " + (err && err.message ? err.message : String(err)))
                    return
                }
            }

            const batch = warmQueue.splice(0, WARM_BATCH_SIZE)
            if (!batch.length) return

            warmProgress.set({ done: warmQueueTotal - warmQueue.length, total: warmQueueTotal })

            try {
                await refreshSchedulesBatch(batch)
                const t = Date.now()
                const queueDrained = warmQueue.length === 0
                if (queueDrained || t - lastWarmRefreshAt > WARM_REFRESH_THROTTLE_MS) {
                    lastWarmRefreshAt = t
                    refreshSchedule(queueDrained)
                }
            } catch (err) {
                // this batch failed - it'll be retried once the queue rebuilds
            }
        }

        warmNext()
        ctx.setInterval(() => {
            warmNext()
        }, WARM_TICK_MS)
    })
}
