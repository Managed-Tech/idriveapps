'use strict';
/**
 * prayers.js - Authentic Tefillas Haderech texts for Ashkenaz, Sefard / Ari,
 * and Edot HaMizrach in Hebrew, English, and Transliteration.
 *
 * All strings strictly use characters present in kit/runtime/fonts/hebrew.json
 * and label.json (Hebrew Alef-Tav + geresh/gershayim/maqaf + standard ASCII +
 * middle dot / en-dash / em-dash) so no glyph ever renders as '?'.
 */

const NUSACH_ORDER = ['ashkenaz', 'sefard', 'edot'];

const NUSACH_META = {
    ashkenaz: {
        id: 'ashkenaz',
        labelEn: 'Ashkenaz',
        labelHe: 'נוסח אשכנז',
        shortHe: 'אשכנז',
    },
    sefard: {
        id: 'sefard',
        labelEn: 'Sefard / Ari',
        labelHe: 'נוסח ספרד',
        shortHe: 'ספרד',
    },
    edot: {
        id: 'edot',
        labelEn: 'Edot HaMizrach',
        labelHe: 'עדות המזרח',
        shortHe: 'ע״מ',
    },
};

const CLOSING_VERSES = {
    he: [
        'ויעקב הלך לדרכו ויפגעו בו מלאכי אלהים. ויאמר יעקב כאשר ראם מחנה אלהים זה, ויקרא שם המקום ההוא מחנים.',
        'לישועתך קויתי ה׳. קויתי ה׳ לישועתך. ה׳ לישועתך קויתי.',
        'כי מלאכיו יצוה לך, לשמרך בכל דרכיך. ה׳ ישמר צאתך ובואך, מעתה ועד עולם.',
    ],
    en: [
        'And Jacob went on his way, and angels of God encountered him. And Jacob said when he saw them, "This is a camp of God," and he named that place Mahanaim.',
        'For Your salvation I hope, O Lord. I hope, O Lord, for Your salvation. O Lord, for Your salvation I hope.',
        'For He will command His angels concerning you, to guard you in all your ways. The Lord will guard your departure and your arrival, from this time forth and forever.',
    ],
    tr: [
        'VeYaakov halach ledarko vayifge\'u vo malachei Elohim. Vayomer Yaakov ka\'asher ra\'am machaneh Elohim zeh, vayikra shem hamakom hahu Machanayim.',
        'Lishu\'atcha kiviti Adonai. Kiviti Adonai lishu\'atcha. Adonai lishu\'atcha kiviti.',
        'Ki malachav yetzaveh lach, lishmorcha bechol derachecha. Adonai yishmor tzeitecha uvo\'echa, me\'atah ve\'ad olam.',
    ],
};

function getPrayer(nusachId, opts) {
    const id = NUSACH_META[nusachId] ? nusachId : 'ashkenaz';
    const ret = !opts || opts.returnSameDay !== false;
    const includeVerses = !!(opts && opts.closingVerses);

    let heBody, heBracha, enBody, enBracha, trBody, trBracha;

    if (id === 'sefard') {
        const retHe = ret ? ' ותחזירנו לשלום' : '';
        const retEn = ret ? ' and return us in peace' : '';
        const retTr = ret ? ' vetachazireinu leshalom' : '';

        heBody =
            'יהי רצון מלפניך ה׳ אלהינו ואלהי אבותינו, ' +
            'שתוליכנו לשלום ותצעידנו לשלום ותדריכנו לשלום ותסמכנו לשלום, ' +
            'ותגיענו למחוז חפצנו לחיים ולשמחה ולשלום' + retHe + '. ' +
            'ותצילנו מכף כל אויב ואורב ולסטים וחיות רעות בדרך, ' +
            'ומכל מיני פורעניות המתרגשות ובאות לעולם. ' +
            'ותשלח ברכה והצלחה בכל מעשה ידינו, ' +
            'ותתננו לחן ולחסד ולרחמים בעיניך ובעיני כל רואינו, ' +
            'ותגמלנו חסדים טובים, ותשמע קול תחנונינו, ' +
            'כי אל שומע תפילה ותחנון אתה.';
        heBracha = 'ברוך אתה ה׳, שומע תפילה.';

        enBody =
            'May it be Your will, Lord our God and God of our fathers, ' +
            'that You lead us toward peace, guide our footsteps toward peace, direct us in peace, and uphold us in peace, ' +
            'and make us reach our desired destination for life, gladness, and peace' + retEn + '. ' +
            'May You rescue us from the hand of every foe, ambush, bandits, and evil beasts along the way, ' +
            'and from all manner of afflictions that assemble to come upon the world. ' +
            'May You send blessing and success in all our handiwork, ' +
            'and grant us grace, kindness, and mercy in Your eyes and in the eyes of all who see us. ' +
            'Bestow upon us abundant kindness and hear the sound of our supplication, ' +
            'for You are a God who hears prayer and supplication.';
        enBracha = 'Blessed are You, Lord, who hears prayer.';

        trBody =
            'Yehi ratzon milfanecha Adonai Eloheinu veElohei avoteinu, ' +
            'shetolicheinu leshalom vetatz\'ideinu leshalom vetadricheinu leshalom vetismecheinu leshalom, ' +
            'vetagi\'einu limchoz cheftzeinu lechayim ulesimchah uleshalom' + retTr + '. ' +
            'Vetatzileinu mikaf kol oyev ve\'orev velistim vechayot ra\'ot baderech, ' +
            'umikol minei pur\'aniyot hamitragshot uva\'ot la\'olam. ' +
            'Vetishlach berachah vehatzlachah bechol ma\'aseh yadeinu, ' +
            'vetitneinu lechen ulechesed ulerachamim be\'einecha uve\'einei kol ro\'einu, ' +
            'vetigmeleinu chasadim tovim, vetishma kol tachanuneinu, ' +
            'ki El shome\'a tefilah vetachanun atah.';
        trBracha = 'Baruch atah Adonai, shome\'a tefilah.';
    } else if (id === 'edot') {
        const retHe = ret ? ' ותחזירנו לשלום' : '';
        const retEn = ret ? ' and return us in peace' : '';
        const retTr = ret ? ' vetachazireinu leshalom' : '';

        heBody =
            'יהי רצון מלפניך ה׳ אלהינו ואלהי אבותינו, ' +
            'שתוליכנו לשלום ותצעידנו לשלום ותדריכנו לשלום ותסמכנו לשלום, ' +
            'ותגיענו למחוז חפצנו לחיים ולשמחה ולשלום' + retHe + '. ' +
            'ותצילנו מכף כל אויב ואורב בדרך, ' +
            'ומכל מיני פורעניות המתרגשות ובאות לעולם. ' +
            'ותשלח ברכה והצלחה בכל מעשה ידינו, ' +
            'ותתננו לחן ולחסד ולרחמים בעיניך ובעיני כל רואינו, ' +
            'כי אל שומע תפילה ותחנון אתה.';
        heBracha = 'ברוך אתה ה׳, שומע תפילה.';

        enBody =
            'May it be Your will, Lord our God and God of our fathers, ' +
            'that You lead us in peace, direct our steps in peace, guide us in peace, and uphold us in peace, ' +
            'and bring us to our desired destination in life, joy, and peace' + retEn + '. ' +
            'Deliver us from the hand of every enemy and ambush along the way, ' +
            'and from all kinds of calamities that gather and come upon the world. ' +
            'Send blessing and success in all the work of our hands, ' +
            'and grant us favor, kindness, and compassion in Your eyes and in the eyes of all who see us, ' +
            'for You are a God who hears prayer and supplication.';
        enBracha = 'Blessed are You, Lord, who hears prayer.';

        trBody =
            'Yehi ratzon milfanecha Adonai Eloheinu veElohei avoteinu, ' +
            'shetolicheinu leshalom vetatz\'ideinu leshalom vetadricheinu leshalom vetismecheinu leshalom, ' +
            'vetagi\'einu limchoz cheftzeinu lechayim ulesimchah uleshalom' + retTr + '. ' +
            'Vetatzileinu mikaf kol oyev ve\'orev baderech, ' +
            'umikol minei pur\'aniyot hamitragshot uva\'ot la\'olam. ' +
            'Vetishlach berachah vehatzlachah bechol ma\'aseh yadeinu, ' +
            'vetitneinu lechen ulechesed ulerachamim be\'einecha uve\'einei kol ro\'einu, ' +
            'ki El shome\'a tefilah vetachanun atah.';
        trBracha = 'Baruch atah Adonai, shome\'a tefilah.';
    } else {
        // Ashkenaz (default)
        const retHe = ret ? ' ותחזירנו לשלום' : '';
        const retEn = ret ? ' and return us in peace' : '';
        const retTr = ret ? ' vetachazireinu leshalom' : '';

        heBody =
            'יהי רצון מלפניך ה׳ אלהינו ואלהי אבותינו, ' +
            'שתוליכנו לשלום ותצעידנו לשלום, ' +
            'ותגיענו למחוז חפצנו לחיים ולשמחה ולשלום' + retHe + '. ' +
            'ותצילנו מכף כל אויב ואורב ולסטים וחיות רעות בדרך, ' +
            'ומכל מיני פורעניות המתרגשות לבוא לעולם. ' +
            'ותשלח ברכה בכל מעשה ידינו, ' +
            'ותתננו לחן ולחסד ולרחמים בעיניך ובעיני כל רואינו, ' +
            'ותשמע קול תחנונינו, כי אל שומע תפילה ותחנון אתה.';
        heBracha = 'ברוך אתה ה׳, שומע תפילה.';

        enBody =
            'May it be Your will, Lord our God and God of our fathers, ' +
            'that You lead us toward peace, guide our footsteps toward peace, ' +
            'and make us reach our desired destination for life, gladness, and peace' + retEn + '. ' +
            'May You rescue us from the hand of every foe, ambush, bandits, and evil beasts along the way, ' +
            'and from all manner of punishments that assemble to come upon the world. ' +
            'May You send blessing in our every handiwork, ' +
            'and grant us grace, kindness, and mercy in Your eyes and in the eyes of all who see us. ' +
            'May You hear the sound of our humble request, because You are God who hears prayer requests.';
        enBracha = 'Blessed are You, Lord, who hears prayer.';

        trBody =
            'Yehi ratzon milfanecha Adonai Eloheinu veElohei avoteinu, ' +
            'shetolicheinu leshalom vetatz\'ideinu leshalom, ' +
            'vetagi\'einu limchoz cheftzeinu lechayim ulesimchah uleshalom' + retTr + '. ' +
            'Vetatzileinu mikaf kol oyev ve\'orev velistim vechayot ra\'ot baderech, ' +
            'umikol minei pur\'aniyot hamitragshot lavo la\'olam. ' +
            'Vetishlach berachah bechol ma\'aseh yadeinu, ' +
            'vetitneinu lechen ulechesed ulerachamim be\'einecha uve\'einei kol ro\'einu, ' +
            'vetishma kol tachanuneinu, ki El shome\'a tefilah vetachanun atah.';
        trBracha = 'Baruch atah Adonai, shome\'a tefilah.';
    }

    return {
        meta: NUSACH_META[id],
        titleHe: 'תפילת הדרך',
        titleEn: 'TEFILLAS HADERECH',
        subtitleEn: 'Traveler\'s Prayer  ·  ' + NUSACH_META[id].labelEn,
        he: { body: heBody, bracha: heBracha, verses: includeVerses ? CLOSING_VERSES.he : [] },
        en: { body: enBody, bracha: enBracha, verses: includeVerses ? CLOSING_VERSES.en : [] },
        tr: { body: trBody, bracha: trBracha, verses: includeVerses ? CLOSING_VERSES.tr : [] },
    };
}

module.exports = { NUSACH_ORDER, NUSACH_META, getPrayer };
