use lens_contract::profiles::ProfileProjection;

pub fn position(projection: &ProfileProjection, vector: &[f32]) -> Option<(f64, f64)> {
    let norm = vector
        .iter()
        .map(|value| f64::from(*value).powi(2))
        .sum::<f64>()
        .sqrt();
    if norm == 0.0 || !norm.is_finite() {
        return None;
    }
    let mut neighbors: Vec<_> = projection
        .anchors
        .iter()
        .filter_map(|anchor| {
            if anchor.vector.len() != vector.len() {
                return None;
            }
            let other = anchor
                .vector
                .iter()
                .map(|value| f64::from(*value).powi(2))
                .sum::<f64>()
                .sqrt();
            if other == 0.0 || !other.is_finite() {
                return None;
            }
            let cosine = vector
                .iter()
                .zip(&anchor.vector)
                .map(|(a, b)| f64::from(*a) * f64::from(*b))
                .sum::<f64>()
                / (norm * other);
            let distance = (1.0 - cosine).max(0.0);
            distance.is_finite().then_some((distance, anchor))
        })
        .collect();
    neighbors.sort_by(|a, b| a.0.total_cmp(&b.0));
    let first = neighbors.first()?;
    if first.0 < 1e-8 {
        return Some((first.1.x, first.1.y));
    }
    let (x, y, weight) =
        neighbors
            .iter()
            .take(4)
            .fold((0.0, 0.0, 0.0), |(x, y, weight), (distance, anchor)| {
                let w = 1.0 / distance.max(1e-8).powi(2);
                (x + w * anchor.x, y + w * anchor.y, weight + w)
            });
    Some((x / weight, y / weight))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lens_contract::profiles::ProjectionAnchor;
    use rstest::{fixture, rstest};

    #[fixture]
    fn projection() -> ProfileProjection {
        ProfileProjection {
            model: "embedding-model".into(),
            anchors: vec![
                ProjectionAnchor {
                    vector: vec![1.0, 0.0],
                    x: -10.0,
                    y: 4.0,
                },
                ProjectionAnchor {
                    vector: vec![0.0, 1.0],
                    x: 10.0,
                    y: 8.0,
                },
            ],
            skipped: Vec::new(),
        }
    }

    #[rstest]
    #[case::matching_direction(vec![3.0, 0.0], Some((-10.0, 4.0)))]
    #[case::between_anchors(vec![1.0, 1.0], Some((0.0, 6.0)))]
    #[case::wrong_dimensions(vec![1.0], None)]
    #[case::empty(vec![], None)]
    #[case::zero_norm(vec![0.0, 0.0], None)]
    #[case::nonfinite(vec![f32::NAN, 1.0], None)]
    fn projects_new_runs_against_fixed_anchors(
        projection: ProfileProjection,
        #[case] vector: Vec<f32>,
        #[case] expected: Option<(f64, f64)>,
    ) {
        assert_eq!(position(&projection, &vector), expected);
    }
}
