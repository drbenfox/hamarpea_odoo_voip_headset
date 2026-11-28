from odoo import api, fields, models
from odoo.exceptions import ValidationError


class HeadsetProfile(models.Model):
    _name = "hamarpea.voip.headset.profile"
    _description = "VoIP Headset Profile"
    _order = "sequence, id"

    name = fields.Char(required=True)
    active = fields.Boolean(default=True)
    sequence = fields.Integer(default=10)
    vendor_id = fields.Integer(readonly=True)
    product_id = fields.Integer(readonly=True)
    product_name = fields.Char(readonly=True)
    device_summary = fields.Char(compute="_compute_device_summary")
    answer_control = fields.Selection(
        [
            ("hook", "Hook switch"),
            ("line_busy", "Line busy key"),
            ("button7", "Button 7"),
            ("flash", "Flash"),
        ],
        default="hook",
        required=True,
        help="Button that answers a ringing call. Lifting the hook while ringing always answers too.",
    )
    reject_control = fields.Selection(
        [
            ("none", "None"),
            ("button7", "Button 7"),
            ("line_busy", "Line busy key"),
        ],
        default="none",
        required=True,
    )
    mute_control = fields.Selection(
        [("phone_mute", "Phone mute"), ("none", "None")],
        default="phone_mute",
        required=True,
    )
    hold_control = fields.Selection(
        [("flash", "Flash"), ("none", "None")],
        default="flash",
        required=True,
    )
    ring_with_sound = fields.Boolean(
        default=True,
        help="Ring light and ringer sound. Off: ring light only.",
    )
    has_keypad = fields.Boolean()
    keypad_zero_value = fields.Integer(
        default=1,
        help="Keypad report value of the 0 key. Normally set by Learn.",
    )
    dial_from_keypad = fields.Boolean(
        help="Collect digits typed on the base while idle and call on off-hook.",
    )
    teams_button_action = fields.Selection(
        [
            ("none", "None"),
            ("open_record", "Open caller's record"),
            ("open_dialer", "Open dialer"),
            ("callback_missed", "Call back last missed call"),
        ],
        default="none",
        required=True,
    )
    learned_map = fields.Json()
    notes = fields.Text()

    @api.depends("product_name", "vendor_id", "product_id")
    def _compute_device_summary(self):
        for rec in self:
            if rec.vendor_id or rec.product_id:
                rec.device_summary = "%s · %s / %s" % (
                    rec.product_name or "",
                    rec.vendor_id,
                    rec.product_id,
                )
            else:
                rec.device_summary = False

    @api.constrains("vendor_id", "product_id", "active")
    def _check_unique_device(self):
        for rec in self.filtered(lambda r: r.active and (r.vendor_id or r.product_id)):
            if self.search_count(
                [
                    ("id", "!=", rec.id),
                    ("vendor_id", "=", rec.vendor_id),
                    ("product_id", "=", rec.product_id),
                ]
            ):
                raise ValidationError(
                    self.env._("There is already an active profile for this device.")
                )
