{
    "name": "Hamarpea VoIP Headset (WebHID)",
    "version": "18.0.1.1.0",
    "summary": "Answer, reject, hang up, mute and hold Odoo VoIP calls from a USB/DECT headset over WebHID",
    "category": "Productivity",
    "author": "drbenfox@hamarpea",
    "website": "https://www.hamarpea.com",
    "license": "OPL-1",
    "depends": ["voip", "phone_validation"],
    "data": [
        "security/ir.model.access.csv",
        "data/headset_profile_data.xml",
        "views/headset_profile_views.xml",
    ],
    "assets": {
        "web.assets_backend": [
            "hamarpea_odoo_voip_headset/static/src/**/*",
        ],
    },
    "icon": "/hamarpea_odoo_voip_headset/static/description/icon.png",
    "installable": True,
    "application": False,
}
