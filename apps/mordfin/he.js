'use strict';
/**
 * he.js - Hebrew UI translations & Jellyfin Hebrew audio/subtitle stream selector for Mordfin.
 */

const HE_UI = {
    'Home': 'בית',
    'Library': 'ספרייה',
    'Search': 'חיפוש',
    'Player': 'נגן',
    'Connect': 'חיבור',
    'Settings': 'הגדרות',
    'Continue Watching & Next Up': 'המשך צפייה והבא בתור',
    'Libraries': 'ספריות',
    'Refresh': 'רענן',
    'Resume': 'המשך',
    'Play Now': 'נגן עכשיו',
    'Play': 'נגן',
    'Pause': 'השהה',
    'Stop': 'עצור',
    'Details': 'פרטים',
    'Open': 'פתח',
    'Back': 'חזור',
    'Clear': 'נקה',
    'Cancel': 'ביטול',
    'Done': 'אישור',
    'Prev': 'הקודם',
    'Next': 'הבא',
    'Queue': 'תור',
    'Video': 'וידאו',
    'Audio Only': 'אודיו בלבד',
    'Show Video': 'הצג וידאו',
    'Driving': 'נהיגה',
    'Full Screen': 'מסך מלא',
    'Exit Full': 'צא ממסך מלא',
    'Left Bar: Off': 'סרגל צד: מוסתר',
    'Left Bar: On': 'סרגל צד: מוצג',
    'Crop: Fit': 'התאמה: רגיל',
    'Crop: Zoom': 'התאמה: זום',
    'Crop: Fill': 'התאמה: מילוי',
    'Now Playing': 'מתנגן כעת',
    'Nothing playing right now': 'לא מתנגן דבר כרגע',
    'Browse Home': 'חזור לבית',
    'Open Library': 'פתח ספרייה',
    'Sign In': 'התחבר',
    'Sign Out': 'התנתק',
    'Quick Connect': 'חיבור מהיר',
    'Keyboard': 'מקלדת',
    'Recent Searches': 'חיפושים אחרונים',
    'Searching...': 'מחפש...',
    'Saved Servers': 'שרתים שמורים',
    'Scan with Phone': 'סרוק בטלפון',
    'LIVE': 'מחובר',
    'DEMO': 'הדגמה',
    'OFFLINE': 'לא מקוון',
    'PLAYING': 'מתנגן',
    'AUDIO ONLY': 'אודיו בלבד',
    'Sort: A-Z': 'מיון: א-ת',
    'Sort: Newest': 'מיון: חדש',
    'Sort: Rating': 'מיון: דירוג',
    'Server URL': 'כתובת שרת',
    'Username': 'שם משתמש',
    'Password': 'סיסמה',
    'Loading Jellyfin library...': 'טוען ספריית Jellyfin...',
    'Open Connect': 'פתח חיבור',
};

function tr(lang, key) {
    if (lang === 'he' && Object.prototype.hasOwnProperty.call(HE_UI, key)) {
        return HE_UI[key];
    }
    return key;
}

function matchesLang(streamLang, pref) {
    if (!streamLang || !pref || pref === 'auto' || pref === 'off') return false;
    const l = String(streamLang).toLowerCase();
    if (pref === 'heb') return l === 'heb' || l === 'he' || l === 'iw' || l.indexOf('hebrew') >= 0 || l.indexOf('עבר') >= 0;
    if (pref === 'eng') return l === 'eng' || l === 'en' || l.indexOf('english') >= 0;
    return l === pref;
}

/**
 * Inspect item.MediaSources[0].MediaStreams to select preferred audio & subtitle stream indices
 * (e.g. Hebrew audio track or burned-in Hebrew subtitles).
 */
function pickStreamIndices(item, audioPref, subPref) {
    const out = { audioStreamIndex: undefined, subtitleStreamIndex: undefined };
    const ms = item && Array.isArray(item.MediaSources) && item.MediaSources[0];
    const streams = (ms && Array.isArray(ms.MediaStreams)) ? ms.MediaStreams : [];
    if (!streams.length) return out;

    if (audioPref && audioPref !== 'auto') {
        const match = streams.find((s) => s && s.Type === 'Audio' && matchesLang(s.Language || s.DisplayLanguage || s.Title, audioPref));
        if (match && typeof match.Index === 'number') out.audioStreamIndex = match.Index;
    }

    if (subPref && subPref !== 'off') {
        // Prefer text-based subtitles (srt/ass/vtt/subrip) so Jellyfin FFmpeg burns them cleanly
        const textSubs = streams.filter((s) => s && s.Type === 'Subtitle' && s.IsTextSubtitleStream !== false && matchesLang(s.Language || s.DisplayLanguage || s.Title, subPref));
        const anySubs = streams.filter((s) => s && s.Type === 'Subtitle' && matchesLang(s.Language || s.DisplayLanguage || s.Title, subPref));
        const chosen = textSubs[0] || anySubs[0];
        if (chosen && typeof chosen.Index === 'number') out.subtitleStreamIndex = chosen.Index;
    }
    return out;
}

module.exports = { HE_UI, tr, pickStreamIndices, matchesLang };
