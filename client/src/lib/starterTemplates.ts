export interface StarterTemplate {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  openTab: 'images' | 'cad';
  scadCode: string | null;
}

const PHONE_STAND_SCAD = `// Parametric Phone Stand
width = 75; // [50:120]
depth = 85; // [60:120]
tilt_angle = 18; // [10:35]
wall = 4; // [2.5:8]
$fn = 36;

module phone_stand() {
  back_height = depth * 0.85;
  lip_height = wall * 2.6;
  cradle_x = 18;
  cable_slot_w = width * 0.28;
  top_x = cradle_x + sin(tilt_angle) * back_height;
  top_y = wall + cos(tilt_angle) * back_height;
  brace_start_x = min(depth - wall, top_x + wall);

  translate([0, -depth / 2, 0])
    difference() {
      rotate([90, 0, 90])
        linear_extrude(height = width, center = true)
          union() {
            square([depth, wall]);

            hull() {
              translate([wall * 0.5, wall * 0.5]) circle(d = wall);
              translate([wall * 0.5, lip_height]) circle(d = wall);
            }

            hull() {
              translate([cradle_x, wall * 0.5]) circle(d = wall);
              translate([top_x, top_y]) circle(d = wall);
            }

            hull() {
              translate([brace_start_x, wall * 0.5]) circle(d = wall);
              translate([
                cradle_x + sin(tilt_angle) * (back_height * 0.55),
                wall + cos(tilt_angle) * (back_height * 0.55),
              ]) circle(d = wall);
            }
          }

      translate([-cable_slot_w / 2, -1, -0.5])
        cube([cable_slot_w, cradle_x - wall * 0.6 + 1, wall + lip_height + 2]);
    }
}

phone_stand();
`;

const SNAP_BOX_SCAD = `// Parametric Snap-Fit Box
length = 70; // [30:140]
width = 50; // [30:120]
height = 30; // [15:80]
wall = 2.4; // [1.6:5]
$fn = 32;

module rounded_box_2d(len, wid, r) {
  hull() {
    for (sx = [-1, 1], sy = [-1, 1]) {
      translate([sx * (len / 2 - r), sy * (wid / 2 - r)])
        circle(r = r);
    }
  }
}

module snap_box() {
  outer_r = min(wall * 1.6, min(length, width) * 0.16);
  inner_len = length - 2 * wall;
  inner_wid = width - 2 * wall;
  inner_r = max(0.5, outer_r - wall);
  lip_h = max(2.0, wall * 1.1);
  lip_thick = wall * 0.5;
  lip_outer_len = inner_len + 2 * lip_thick;
  lip_outer_wid = inner_wid + 2 * lip_thick;
  lip_outer_r = inner_r + lip_thick;
  nub_len = length * 0.22;
  nub_r = min(0.55, lip_thick * 0.45);

  difference() {
    union() {
      linear_extrude(height = height)
        rounded_box_2d(length, width, outer_r);

      translate([0, 0, height - 0.5])
        linear_extrude(height = lip_h + 0.5)
          rounded_box_2d(lip_outer_len, lip_outer_wid, lip_outer_r);

      for (sy = [-1, 1]) {
        translate([0, sy * (lip_outer_wid / 2 - nub_r * 0.3), height + lip_h * 0.5])
          rotate([0, 90, 0])
            cylinder(h = nub_len, r = nub_r, center = true);
      }
    }

    translate([0, 0, wall])
      linear_extrude(height = height + lip_h + 2)
        rounded_box_2d(inner_len, inner_wid, inner_r);
  }
}

snap_box();
`;

const KEYCHAIN_SCAD = `// Parametric Keychain Tag
tag_length = 55; // [30:90]
tag_width = 22; // [14:40]
thickness = 3.2; // [2:6]
hole_diameter = 5; // [3:10]
$fn = 40;

module rounded_rect_2d(len, wid, r) {
  hull() {
    for (sx = [-1, 1], sy = [-1, 1]) {
      translate([sx * (len / 2 - r), sy * (wid / 2 - r)])
        circle(r = r);
    }
  }
}

module keychain_tag() {
  corner_r = min(tag_width * 0.35, tag_length * 0.25);
  rim_w = 1.8;
  rim_h = 0.8;
  hole_x = -tag_length / 2 + hole_diameter / 2 + 3.5;
  boss_r = hole_diameter / 2 + 2.0;

  difference() {
    union() {
      linear_extrude(height = thickness)
        rounded_rect_2d(tag_length, tag_width, corner_r);

      translate([0, 0, thickness - 0.2])
        linear_extrude(height = rim_h + 0.2)
          difference() {
            rounded_rect_2d(tag_length, tag_width, corner_r);
            rounded_rect_2d(
              max(4, tag_length - 2 * rim_w),
              max(4, tag_width - 2 * rim_w),
              max(0.6, corner_r - rim_w)
            );
          }

      translate([hole_x, 0, 0])
        cylinder(h = thickness + rim_h, r = min(boss_r, tag_width * 0.45));
    }

    translate([hole_x, 0, -0.5])
      cylinder(h = thickness + rim_h + 1.5, d = hole_diameter);
  }
}

keychain_tag();
`;

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: 'phone-stand',
    title: 'Phone Stand',
    subtitle: 'Angled desk stand with cable pass-through',
    badge: 'Parametric',
    openTab: 'images',
    scadCode: PHONE_STAND_SCAD,
  },
  {
    id: 'snap-box',
    title: 'Snap-Fit Box',
    subtitle: 'Rounded storage box with stepped rim lip',
    badge: 'Parametric',
    openTab: 'images',
    scadCode: SNAP_BOX_SCAD,
  },
  {
    id: 'keychain',
    title: 'Keychain Tag',
    subtitle: 'Rounded tag with raised rim and keyring hole',
    badge: 'Parametric',
    openTab: 'images',
    scadCode: KEYCHAIN_SCAD,
  },
  {
    id: 'import-cad',
    title: 'Import CAD / STL',
    subtitle: 'Upload STEP, IGES, STL, OBJ, 3MF, SVG & more',
    badge: '16 Formats',
    openTab: 'cad',
    scadCode: null,
  },
];
